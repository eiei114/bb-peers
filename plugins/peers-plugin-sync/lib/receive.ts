// The computer that receives: what it has, taking a folder plugin's files, and
// installing. Each copy lives in ~/.bb-peers-plugin-sync/plugins/<id>/<digest>/,
// outside this plugin's own storage so removing Peers Plugin Sync keeps the plugins
// it brought; bb installs it from there as a folder plugin, so moving to a new
// copy keeps the plugin's settings. Installs run as jobs, one at a time: a
// call through Peers must answer within seconds, and npm takes longer.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, platform } from "node:os";
import { dirname, join, resolve } from "node:path";
import { sha256 } from "./files";
import { folderOf, installedRows, isSyncable } from "./local";
import { declaresDependencies, describeNpm, npmInstall } from "./npm";
import { isSafeRelativePath, type PeerJobState, type PluginState } from "./plan";

const ROOT = join(homedir(), ".bb-peers-plugin-sync");
const COPIES = join(ROOT, "plugins");
const STAGING = join(ROOT, "staging");
const TRANSFER_TTL_MS = 60 * 60_000;
const JOB_TTL_MS = 60 * 60_000;
/** Installing Peers Plugin Sync itself restarts it, so that waits until the job has answered. */
const SELF_INSTALL_DELAY_MS = 1_500;
const COPY = "copy:";

interface FileSpec {
  path: string;
  sha256: string;
  size: number;
}

interface CopyRecord {
  digest: string;
  dir: string;
  /** path → SHA-256 of the files in `dir`. */
  files: Record<string, string>;
  at: number;
}

interface Transfer {
  id: string;
  pluginId: string;
  digest: string;
  files: FileSpec[];
  need: Set<string>;
  received: Set<string>;
  dir: string;
  at: number;
}

interface PeerJob {
  state: PeerJobState;
  message: string | null;
  replaceable: boolean;
  at: number;
}

/** The plugin is here from another kind of source: Replace on the other computer installs its copy instead. */
class ReplaceNeeded extends Error {}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function samePath(a: string, b: string): boolean {
  const left = resolve(a);
  const right = resolve(b);
  return process.platform === "win32" || process.platform === "darwin"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function within(root: string, relative: string): string {
  return join(root, ...relative.split("/"));
}

export interface ReceiverDeps {
  protocol: number;
  selfVersion: () => Promise<string>;
}

export function createReceiver(bb: BbPluginApi, deps: ReceiverDeps) {
  const transfers = new Map<string, Transfer>();
  const jobs = new Map<string, PeerJob>();
  let queue: Promise<void> = Promise.resolve();

  // Transfers live in memory: whatever a restart left half-received goes.
  void rm(STAGING, { recursive: true, force: true }).catch(() => undefined);

  /** Forget a transfer and delete its received files. */
  async function discard(transfer: Transfer): Promise<void> {
    transfers.delete(transfer.id);
    await rm(transfer.dir, { recursive: true, force: true }).catch(() => undefined);
  }

  function prune(): void {
    const now = Date.now();
    for (const transfer of transfers.values()) {
      if (now - transfer.at < TRANSFER_TTL_MS) continue;
      void discard(transfer);
    }
    for (const [id, job] of jobs) {
      if ((job.state === "done" || job.state === "failed") && now - job.at > JOB_TTL_MS) jobs.delete(id);
    }
  }

  async function copyRecord(pluginId: string): Promise<CopyRecord | null> {
    const record = await bb.storage.kv.get<CopyRecord>(COPY + pluginId);
    return record !== undefined && record !== null && typeof record.dir === "string" && typeof record.digest === "string"
      ? record
      : null;
  }

  async function inventory() {
    const plugins: PluginState[] = [];
    for (const row of (await installedRows(bb)).filter(isSyncable)) {
      const dir = folderOf(row);
      let digest: string | null = null;
      if (dir !== null) {
        const record = await copyRecord(row.id);
        if (record !== null && samePath(record.dir, dir)) digest = record.digest;
      }
      plugins.push({
        id: row.id,
        name: row.name,
        version: row.version,
        enabled: row.enabled,
        status: row.status,
        kind: dir !== null ? "path" : "managed",
        source: row.source,
        subdirectory: null,
        digest,
      });
    }
    const npm = describeNpm();
    return {
      protocol: deps.protocol,
      version: await deps.selfVersion(),
      platform: `${platform()} ${process.arch}`,
      npm: npm.text,
      npmOk: npm.ok,
      plugins,
    };
  }

  async function stageBegin(input: { transferId: string; pluginId: string; digest: string; files: FileSpec[] }) {
    prune();
    const seen = new Set<string>();
    for (const file of input.files) {
      if (!isSafeRelativePath(file.path)) throw new Error(`refused the file path ${JSON.stringify(file.path)}`);
      if (seen.has(file.path)) throw new Error(`${file.path} is listed twice`);
      seen.add(file.path);
    }
    if (!seen.has("package.json")) throw new Error("a plugin folder needs its package.json");
    const record = await copyRecord(input.pluginId);
    const have = record !== null && existsSync(record.dir) ? record.files : {};
    const need = input.files.filter((file) => have[file.path] !== file.sha256).map((file) => file.path);
    const dir = join(STAGING, input.transferId);
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    transfers.set(input.transferId, {
      id: input.transferId,
      pluginId: input.pluginId,
      digest: input.digest,
      files: input.files,
      need: new Set(need),
      received: new Set(),
      dir,
      at: Date.now(),
    });
    return { need };
  }

  async function stagePut(input: { transferId: string; files: { path: string; data: string }[] }) {
    const transfer = transfers.get(input.transferId);
    if (transfer === undefined) throw new Error("this transfer is not known here (it may have expired); sync again");
    for (const file of input.files) {
      const spec = transfer.files.find((entry) => entry.path === file.path);
      if (spec === undefined || !transfer.need.has(file.path)) throw new Error(`${file.path} was not asked for`);
      const data = Buffer.from(file.data, "base64");
      if (data.length !== spec.size || sha256(data) !== spec.sha256) throw new Error(`${file.path} arrived damaged`);
      const target = within(transfer.dir, file.path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, data);
      transfer.received.add(file.path);
    }
    transfer.at = Date.now();
    return { ok: true };
  }

  function enqueue(pluginId: string, work: () => Promise<string | null>): string {
    const jobId = randomUUID();
    jobs.set(jobId, { state: "queued", message: null, replaceable: false, at: Date.now() });
    queue = queue.then(async () => {
      const job = jobs.get(jobId);
      if (job === undefined) return;
      job.state = "running";
      try {
        job.message = await work();
        job.state = "done";
      } catch (cause) {
        job.state = "failed";
        job.message = errorText(cause);
        job.replaceable = cause instanceof ReplaceNeeded && pluginId !== bb.pluginId;
        bb.log.warn(`Peers Plugin Sync could not install ${pluginId}: ${job.message}`);
      }
      job.at = Date.now();
    });
    return jobId;
  }

  async function setEnabled(pluginId: string, enabled: boolean): Promise<void> {
    const row = (await installedRows(bb)).find((entry) => entry.id === pluginId);
    if (row === undefined || row.enabled === enabled) return;
    if (enabled) await bb.sdk.plugins.enable({ pluginId });
    else await bb.sdk.plugins.disable({ pluginId });
  }

  /** Copies of the plugin other than `keep`. */
  async function removeOtherCopies(pluginId: string, keep: string): Promise<void> {
    const dir = join(COPIES, pluginId);
    let names: string[] = [];
    try {
      names = await readdir(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const path = join(dir, name);
      if (!samePath(path, keep)) await rm(path, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async function installCopy(transfer: Transfer, enabled: boolean, replace: boolean): Promise<string | null> {
    const pluginId = transfer.pluginId;
    const self = pluginId === bb.pluginId;
    const existing = (await installedRows(bb)).find((row) => row.id === pluginId) ?? null;
    const existingDir = existing !== null ? folderOf(existing) : null;
    if (existing !== null && existingDir === null) {
      if (self) throw new Error("Peers Plugin Sync is installed here from its source; it updates through bb here, not as a copy");
      if (!replace) {
        throw new ReplaceNeeded(
          `${pluginId} is installed here from ${existing.source}; Replace installs the synced copy instead (bb removes its settings here first)`,
        );
      }
    }
    const previous = await copyRecord(pluginId);
    const target = join(COPIES, pluginId, transfer.digest.slice(0, 16));
    const ready = previous !== null && previous.digest === transfer.digest && samePath(previous.dir, target) && existsSync(target);
    if (!ready) {
      await rm(target, { recursive: true, force: true });
      await mkdir(target, { recursive: true });
      try {
        for (const file of transfer.files) {
          const destination = within(target, file.path);
          await mkdir(dirname(destination), { recursive: true });
          if (transfer.received.has(file.path)) {
            await cp(within(transfer.dir, file.path), destination);
            continue;
          }
          if (previous === null) throw new Error(`${file.path} did not arrive`);
          const data = await readFile(within(previous.dir, file.path));
          if (sha256(data) !== file.sha256) throw new Error(`${file.path} changed in the copy here; sync again`);
          await writeFile(destination, data);
        }
        const manifest: unknown = JSON.parse(await readFile(join(target, "package.json"), "utf8"));
        if (declaresDependencies(manifest)) {
          const modules = previous !== null ? join(previous.dir, "node_modules") : null;
          if (modules !== null && existsSync(modules)) {
            // A head start: npm then only changes what differs.
            await cp(modules, join(target, "node_modules"), { recursive: true, verbatimSymlinks: true }).catch(() => undefined);
          }
          await npmInstall(target);
        }
      } catch (cause) {
        await rm(target, { recursive: true, force: true }).catch(() => undefined);
        throw cause;
      }
    }
    const record: CopyRecord = {
      digest: transfer.digest,
      dir: target,
      files: Object.fromEntries(transfer.files.map((file) => [file.path, file.sha256])),
      at: Date.now(),
    };
    const source = `path:${target}`;
    if (self) {
      // Installing itself restarts this plugin: answer first, then install.
      await bb.storage.kv.set(COPY + pluginId, record);
      setTimeout(() => {
        void (async () => {
          if (existingDir !== null && samePath(existingDir, target)) await bb.sdk.plugins.reload({ pluginId });
          else await bb.sdk.plugins.install({ source });
        })().catch((cause) => bb.log.warn(`Peers Plugin Sync could not install its new copy: ${errorText(cause)}`));
      }, SELF_INSTALL_DELAY_MS);
      return "Peers Plugin Sync restarts with the new copy";
    }
    try {
      if (existing !== null && existingDir === null) await bb.sdk.plugins.remove({ pluginId });
      if (existingDir !== null && samePath(existingDir, target)) await bb.sdk.plugins.reload({ pluginId });
      else await bb.sdk.plugins.install({ source });
    } catch (cause) {
      if (!ready && (existingDir === null || !samePath(existingDir, target))) {
        await rm(target, { recursive: true, force: true }).catch(() => undefined);
      }
      throw cause;
    }
    await bb.storage.kv.set(COPY + pluginId, record);
    await setEnabled(pluginId, enabled);
    await removeOtherCopies(pluginId, target);
    return null;
  }

  async function updateManaged(pluginId: string, version: string, current: string): Promise<void> {
    const installed = async () => (await installedRows(bb)).find((row) => row.id === pluginId)?.version ?? null;
    // bb names a release by its own id (for Git, not the package version) and
    // updates only to the release the caller names, so find this version's
    // among the ones bb offers: in the range it tracks, or in a wider one (a
    // newer 0.x minor is outside ^0.x).
    const isThisVersion = (release: { label: string; version: string } | undefined) =>
      release !== undefined && (release.version === version || release.label === version);
    let reason = `bb here offers no update to ${version}`;
    const entries = await bb.sdk.plugins.checkUpdates({ pluginId }).catch((cause: unknown) => {
      reason = errorText(cause);
      return [];
    });
    const entry = entries.find((candidate) => candidate.id === pluginId);
    const attempts: { range?: string; expectedVersion?: string }[] = [];
    if (entry !== undefined && isThisVersion(entry.candidate)) attempts.push({ expectedVersion: entry.candidate!.version });
    if (entry?.rangeUpgrade !== undefined && isThisVersion(entry.rangeUpgrade.candidate)) {
      attempts.push({ range: entry.rangeUpgrade.range, expectedVersion: entry.rangeUpgrade.candidate.version });
    }
    // Not offered as such (a release bb has not listed yet): the newest in a
    // range that takes this version, checked below.
    if (attempts.length === 0) attempts.push({ range: `^${version}` });
    for (const attempt of attempts) {
      try {
        const result = await bb.sdk.plugins.applyUpdate({ pluginId, ...attempt });
        if (!result.applied) reason = result.detail ?? `bb stayed at ${result.from.label} (${result.outcome})`;
      } catch (cause) {
        reason = errorText(cause);
      }
      const now = await installed();
      if (now === version) return;
      if (now !== null && now !== current) throw new Error(`bb here updated ${pluginId} to ${now}, not ${version}`);
    }
    throw new ReplaceNeeded(`bb here could not update ${pluginId} from ${current} to ${version}: ${reason}`);
  }

  async function installSource(input: {
    pluginId: string;
    mode: "install" | "update" | "replace";
    source: string;
    subdirectory: string | null;
    version: string;
    enabled: boolean;
  }): Promise<string | null> {
    const { pluginId, mode, version } = input;
    const self = pluginId === bb.pluginId;
    const existing = (await installedRows(bb)).find((row) => row.id === pluginId) ?? null;
    const install = () =>
      bb.sdk.plugins.install({ source: input.source, ...(input.subdirectory !== null ? { subdirectory: input.subdirectory } : {}) });
    if (mode === "replace") {
      if (self) throw new Error("Peers Plugin Sync does not replace itself");
      if (existing !== null) await bb.sdk.plugins.remove({ pluginId });
      await install();
    } else if (existing === null) {
      if (mode === "update") throw new Error(`${pluginId} is not installed here`);
      await install();
    } else if (existing.version !== version) {
      if (folderOf(existing) !== null) {
        throw new ReplaceNeeded(`${pluginId} is installed here from a folder (${existing.source})`);
      }
      if (self) {
        // Updating itself restarts this plugin: answer first.
        setTimeout(() => {
          void updateManaged(pluginId, version, existing.version).catch((cause) =>
            bb.log.warn(`Peers Plugin Sync could not update itself: ${errorText(cause)}`),
          );
        }, SELF_INSTALL_DELAY_MS);
        return `Peers Plugin Sync updates to ${version} and restarts`;
      }
      await updateManaged(pluginId, version, existing.version);
    }
    await setEnabled(pluginId, input.enabled);
    return null;
  }

  return {
    handlers: {
      peer_inventory: () => inventory(),
      peer_stage_begin: stageBegin,
      peer_stage_put: stagePut,
      peer_apply_copy: async (input: { transferId: string; enabled: boolean; replace: boolean }) => {
        const transfer = transfers.get(input.transferId);
        if (transfer === undefined) throw new Error("this transfer is not known here (it may have expired); sync again");
        const missing = [...transfer.need].filter((path) => !transfer.received.has(path));
        if (missing.length > 0) throw new Error(`${missing.length} file(s) did not arrive, starting with ${missing[0]}`);
        // Done or failed, the received files have served: the sender starts a
        // new transfer for another try.
        return {
          jobId: enqueue(transfer.pluginId, () => installCopy(transfer, input.enabled, input.replace).finally(() => discard(transfer))),
        };
      },
      peer_apply_source: async (input: Parameters<typeof installSource>[0]) => ({
        jobId: enqueue(input.pluginId, () => installSource(input)),
      }),
      peer_set_enabled: async (input: { pluginId: string; enabled: boolean }) => {
        await setEnabled(input.pluginId, input.enabled);
        return { ok: true };
      },
      peer_job: async (input: { jobId: string }) => {
        const job = jobs.get(input.jobId);
        return job === undefined
          ? { state: "unknown" as const, message: null, replaceable: false }
          : { state: job.state, message: job.message, replaceable: job.replaceable };
      },
    },
  };
}
