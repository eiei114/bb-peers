// The computer that syncs the others: what each connected computer has
// against this one, and the sync job that brings it in line. A folder plugin
// goes over as the files that computer lacks, then installs there as a job
// this one waits on; a Git or npm plugin goes by its source, and bb there
// fetches it. One sync runs at a time.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { inventorySchema, PROTOCOL, type jobItemSchema, type jobSchema, type machineSchema } from "../contract";
import { folderManifest, sha256, type FolderManifest } from "./files";
import { createLocal, toState, type LocalPlugin } from "./local";
import { createPeers, PeerCallError, withTimeout, type PeerServer } from "./peers";
import { applyOrder, needsWork, planFor, type PlanItem } from "./plan";
import { SYNC_CHANGED } from "./signal";

export type Job = z.infer<typeof jobSchema>;
export type JobItem = z.infer<typeof jobItemSchema>;
export type Machine = z.infer<typeof machineSchema>;
type Inventory = z.infer<typeof inventorySchema>;

/** What installs Peers Plugin Sync on a computer that has none. */
export const INSTALL_COMMAND =
  "bb plugin install git:https://github.com/eiei114/bb-peers@^0.1.0 --tag-prefix peers-plugin-sync/ --plugin peers-plugin-sync";

const INVENTORY_TIMEOUT_MS = 10_000;
/** Raw bytes per call; base64 adds a third. */
const CHUNK_BYTES = 512 * 1024;
const JOB_POLL_MS = 1_500;
const JOB_TIMEOUT_MS = 15 * 60_000;
/** Polls in a row that may fail (a slow answer, a reconnect) before the job counts as lost. */
const POLL_FAILURES = 5;
const STATUS_TTL_MS = 5_000;
const LAST_JOB = "last-job";
const AUTO_FINGERPRINT = "auto:fingerprint";
const AUTO_TICK_MS = 60_000;
/** With automatic syncing on, how often computers are checked even when nothing changed here (one may have been offline). */
const AUTO_RECONCILE_MS = 30 * 60_000;

const stageBeginSchema = z.object({ need: z.array(z.string()) });
const okSchema = z.object({ ok: z.boolean() });
const jobIdSchema = z.object({ jobId: z.string() });
const peerJobSchema = z.object({
  state: z.enum(["queued", "running", "done", "failed", "unknown"]),
  message: z.string().nullable(),
  replaceable: z.boolean(),
});

/** A job there failed; `replaceable` when Replace would install this computer's copy instead. */
class RemoteJobError extends Error {
  readonly replaceable: boolean;

  constructor(message: string, replaceable: boolean) {
    super(message);
    this.name = "RemoteJobError";
    this.replaceable = replaceable;
  }
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

export interface SyncRequest {
  serverId?: string | null;
  pluginIds?: string[] | null;
  replace?: string[];
  trigger: "manual" | "auto";
}

export interface SyncerDeps {
  /** The Don't sync setting: plugin ids. */
  exclude: () => Promise<Set<string>>;
  autoSync: () => Promise<boolean>;
}

export function parseExclude(value: unknown): Set<string> {
  return new Set(
    String(value ?? "")
      .split(/[\s,]+/u)
      .map((id) => id.trim())
      .filter((id) => id.length > 0),
  );
}

export function createSyncer(bb: BbPluginApi, deps: SyncerDeps) {
  const local = createLocal(bb);
  const peers = createPeers(bb);
  const selfId = bb.pluginId;
  let current: Job | null = null;
  let last: Job | null = null;
  let lastLoaded = false;
  let statusCache: { at: number; promise: Promise<StatusResult> } | null = null;

  function changed(): void {
    statusCache = null;
    try {
      bb.realtime.publish(SYNC_CHANGED, {});
    } catch {
      // only a nudge for an open page
    }
  }

  async function lastJob(): Promise<Job | null> {
    if (!lastLoaded) {
      lastLoaded = true;
      const stored = await bb.storage.kv.get<Job>(LAST_JOB).catch(() => undefined);
      if (last === null && stored !== undefined && stored !== null) last = stored;
    }
    return last;
  }

  function inventoryOf(server: PeerServer): Promise<Inventory> {
    return withTimeout(
      peers.call(server.serverId, "peer_inventory", null, inventorySchema),
      INVENTORY_TIMEOUT_MS,
      `${server.label} did not answer`,
    );
  }

  /** Why a computer cannot take plugins now, or its inventory. */
  async function reach(server: PeerServer): Promise<{ inventory: Inventory } | { state: Machine["state"]; message: string }> {
    if (server.error !== null) return { state: "offline", message: server.error };
    let inventory: Inventory;
    try {
      inventory = await inventoryOf(server);
    } catch (cause) {
      if (cause instanceof PeerCallError && cause.code === "plugin_not_found") {
        return { state: "missing", message: `Peers Plugin Sync is not installed on ${server.label}` };
      }
      if (cause instanceof PeerCallError && (cause.code === "unknown_method" || cause.code === "plugin_not_running")) {
        return { state: "outdated", message: `Peers Plugin Sync on ${server.label} is not running or too old: ${errorText(cause)}` };
      }
      return { state: "offline", message: errorText(cause) };
    }
    if (inventory.protocol !== PROTOCOL) {
      return {
        state: "outdated",
        message: `Peers Plugin Sync on ${server.label} is ${inventory.version}, which speaks another version of the protocol (${inventory.protocol}, here ${PROTOCOL}); update the older one`,
      };
    }
    return { inventory };
  }

  interface StatusResult {
    peers: boolean;
    local: LocalPlugin[];
    machines: Machine[];
  }

  async function computeStatus(): Promise<StatusResult> {
    const [{ plugins }, servers, exclude] = await Promise.all([local.plugins(), peers.servers(), deps.exclude()]);
    if (servers === null) return { peers: false, local: plugins, machines: [] };
    const states = plugins.map(toState);
    const machines = await Promise.all(
      servers.map(async (server): Promise<Machine> => {
        const reached = await reach(server);
        if (!("inventory" in reached)) {
          return {
            serverId: server.serverId,
            label: server.label,
            state: reached.state,
            message: reached.message,
            version: null,
            npm: null,
            npmOk: null,
            items: [],
          };
        }
        const { inventory } = reached;
        return {
          serverId: server.serverId,
          label: server.label,
          state: "ready",
          message: null,
          version: inventory.version,
          npm: inventory.npm,
          npmOk: inventory.npmOk,
          items: planFor(states, inventory.plugins, { exclude, selfId }),
        };
      }),
    );
    machines.sort((a, b) => a.label.localeCompare(b.label));
    return { peers: true, local: plugins, machines };
  }

  async function status(refresh: boolean) {
    if (refresh || statusCache === null || Date.now() - statusCache.at > STATUS_TTL_MS) {
      const promise = computeStatus();
      statusCache = { at: Date.now(), promise };
      promise.catch(() => {
        statusCache = null;
      });
    }
    const result = await statusCache.promise;
    return {
      peers: result.peers,
      autoSync: await deps.autoSync(),
      local: result.local.map(toState),
      machines: result.machines,
      job: current ?? (await lastJob()),
      installCommand: INSTALL_COMMAND,
    };
  }

  // ---- Applying one item on one computer ----

  async function waitRemoteJob(server: PeerServer, jobId: string): Promise<string | null> {
    const deadline = Date.now() + JOB_TIMEOUT_MS;
    let failures = 0;
    while (Date.now() < deadline) {
      await sleep(JOB_POLL_MS);
      let job: z.infer<typeof peerJobSchema>;
      try {
        job = await peers.call(server.serverId, "peer_job", { jobId }, peerJobSchema);
        failures = 0;
      } catch (cause) {
        failures += 1;
        if (failures >= POLL_FAILURES) throw new Error(`lost touch with ${server.label}: ${errorText(cause)}`);
        continue;
      }
      if (job.state === "done") return job.message;
      if (job.state === "failed") throw new RemoteJobError(job.message ?? "failed", job.replaceable);
      if (job.state === "unknown") throw new Error(`the install on ${server.label} was lost (its Peers Plugin Sync restarted); sync again`);
    }
    throw new Error(`the install on ${server.label} took longer than ${JOB_TIMEOUT_MS / 60_000} minutes`);
  }

  async function sendCopy(server: PeerServer, mine: LocalPlugin, known: FolderManifest | undefined, replace: boolean) {
    if (mine.dir === null) throw new Error(`${mine.id} has no folder here`);
    const manifest = known ?? (await folderManifest(mine.dir));
    const transferId = randomUUID();
    const { need } = await peers.call(
      server.serverId,
      "peer_stage_begin",
      { transferId, pluginId: mine.id, digest: manifest.digest, files: manifest.files },
      stageBeginSchema,
    );
    const byPath = new Map(manifest.files.map((file) => [file.path, file]));
    let batch: { path: string; data: string }[] = [];
    let size = 0;
    const flush = async () => {
      if (batch.length === 0) return;
      await peers.call(server.serverId, "peer_stage_put", { transferId, files: batch }, okSchema);
      batch = [];
      size = 0;
    };
    for (const path of need) {
      const spec = byPath.get(path);
      if (spec === undefined) throw new Error(`${server.label} asked for ${path}, which is not in the plugin`);
      const data = await readFile(join(mine.dir, ...path.split("/")));
      if (sha256(data) !== spec.sha256) throw new Error(`${path} changed while syncing; sync again`);
      if (size > 0 && size + data.length > CHUNK_BYTES) await flush();
      batch.push({ path, data: data.toString("base64") });
      size += data.length;
    }
    await flush();
    const { jobId } = await peers.call(
      server.serverId,
      "peer_apply_copy",
      { transferId, enabled: mine.enabled, replace },
      jobIdSchema,
    );
    const message = await waitRemoteJob(server, jobId);
    const sent = `sent ${need.length} of ${manifest.files.length} files`;
    return message === null ? sent : `${sent}; ${message}`;
  }

  async function applySource(server: PeerServer, mine: LocalPlugin, mode: "install" | "update" | "replace") {
    const { jobId } = await peers.call(
      server.serverId,
      "peer_apply_source",
      {
        pluginId: mine.id,
        mode,
        source: mine.source,
        subdirectory: mine.subdirectory,
        version: mine.version,
        enabled: mine.enabled,
      },
      jobIdSchema,
    );
    return waitRemoteJob(server, jobId);
  }

  async function applyItem(
    server: PeerServer,
    item: PlanItem,
    mine: LocalPlugin,
    manifests: Map<string, FolderManifest>,
    replace: ReadonlySet<string>,
  ): Promise<string | null> {
    if (item.action === "enable" || item.action === "disable") {
      await peers.call(server.serverId, "peer_set_enabled", { pluginId: mine.id, enabled: item.action === "enable" }, okSchema);
      return null;
    }
    const theirs = item.remote;
    const wantReplace = replace.has(mine.id) && mine.id !== selfId;
    if (mine.kind === "path") {
      // Git or npm there: let bb there update it to this version, unless asked to replace it.
      if (theirs !== null && theirs.kind === "managed" && !wantReplace) return applySource(server, mine, "update");
      return sendCopy(server, mine, manifests.get(mine.id), wantReplace);
    }
    if (theirs === null) return applySource(server, mine, "install");
    return applySource(server, mine, wantReplace ? "replace" : "update");
  }

  // ---- The sync job ----

  async function run(job: Job, request: SyncRequest): Promise<void> {
    const replace = new Set(request.replace ?? []);
    const only = request.pluginIds === null || request.pluginIds === undefined ? null : new Set(request.pluginIds);
    const [{ plugins, manifests }, servers, exclude] = await Promise.all([local.plugins(), peers.servers(), deps.exclude()]);
    if (servers === null) {
      job.errors.push({ serverId: "", label: "Peers", message: "Peers is not installed here, so no other computer is connected" });
      return;
    }
    const targets = request.serverId ? servers.filter((server) => server.serverId === request.serverId) : servers;
    if (request.serverId && targets.length === 0) {
      job.errors.push({ serverId: request.serverId, label: request.serverId, message: "that computer is not connected through Peers" });
    }
    const states = plugins.map(toState);
    const byId = new Map(plugins.map((plugin) => [plugin.id, plugin]));
    const plans: { server: PeerServer; items: PlanItem[] }[] = [];
    // Plan every computer first, so the page lists the whole job from the start.
    await Promise.all(
      targets.map(async (server) => {
        const reached = await reach(server);
        if (!("inventory" in reached)) {
          job.errors.push({ serverId: server.serverId, label: server.label, message: reached.message });
          return;
        }
        let items = planFor(states, reached.inventory.plugins, { exclude, selfId }).filter((item) => needsWork(item, replace));
        if (only !== null) items = items.filter((item) => only.has(item.pluginId));
        plans.push({ server, items: applyOrder(items, selfId) });
      }),
    );
    plans.sort((a, b) => a.server.label.localeCompare(b.server.label));
    for (const { server, items } of plans) {
      for (const item of items) {
        job.items.push({
          serverId: server.serverId,
          label: server.label,
          pluginId: item.pluginId,
          name: item.name,
          action: item.action,
          state: "pending",
          message: null,
          replaceable: false,
        });
      }
    }
    changed();
    for (const { server, items } of plans) {
      for (const item of items) {
        const entry = job.items.find((candidate) => candidate.serverId === server.serverId && candidate.pluginId === item.pluginId);
        const mine = byId.get(item.pluginId);
        if (entry === undefined || mine === undefined) continue;
        entry.state = "running";
        changed();
        try {
          entry.message = await applyItem(server, item, mine, manifests, replace);
          entry.state = "done";
        } catch (cause) {
          entry.state = "failed";
          entry.message = errorText(cause);
          entry.replaceable = cause instanceof RemoteJobError && cause.replaceable;
          bb.log.warn(`Peers Plugin Sync could not sync ${item.pluginId} to ${server.label}: ${entry.message}`);
        }
        changed();
      }
    }
  }

  /** Start a sync; while one runs, its id. Resolves when it ends. */
  function start(request: SyncRequest): { jobId: string; done: Promise<Job> } {
    if (current !== null) return { jobId: current.id, done: Promise.resolve(current) };
    const job: Job = {
      id: randomUUID(),
      trigger: request.trigger,
      state: "running",
      startedAt: Date.now(),
      finishedAt: null,
      items: [],
      errors: [],
    };
    current = job;
    changed();
    const done = run(job, request)
      .catch((cause) => {
        job.errors.push({ serverId: "", label: "Peers Plugin Sync", message: errorText(cause) });
      })
      .then(async () => {
        job.state = job.items.some((item) => item.state === "failed") ? "failed" : "done";
        job.finishedAt = Date.now();
        current = null;
        // An automatic check that found nothing to do is not worth showing.
        if (job.trigger === "manual" || job.items.length > 0) {
          last = job;
          await bb.storage.kv.set(LAST_JOB, job).catch(() => undefined);
        }
        changed();
        return job;
      });
    return { jobId: job.id, done };
  }

  async function fingerprint(): Promise<string> {
    const { plugins } = await local.plugins();
    return sha256(
      JSON.stringify(plugins.map((plugin) => [plugin.id, plugin.version, plugin.enabled, plugin.source, plugin.digest])),
    );
  }

  /**
   * With automatic syncing on: sync once this computer's plugins changed and
   * then stayed the same for a minute, and check every computer now and then.
   */
  async function autoLoop(signal: AbortSignal): Promise<void> {
    let synced = (await bb.storage.kv.get<string>(AUTO_FINGERPRINT).catch(() => undefined)) ?? null;
    let pending: string | null = null;
    let checkedAt = 0;
    while (!signal.aborted) {
      await sleep(AUTO_TICK_MS, signal);
      if (signal.aborted) return;
      try {
        if (!(await deps.autoSync())) {
          pending = null;
          continue;
        }
        const now = await fingerprint();
        let due = false;
        if (now !== synced) {
          if (pending === now) due = true;
          else pending = now;
        } else if (Date.now() - checkedAt > AUTO_RECONCILE_MS) {
          due = true;
        }
        if (!due || current !== null) continue;
        await start({ trigger: "auto" }).done;
        checkedAt = Date.now();
        synced = now;
        pending = null;
        await bb.storage.kv.set(AUTO_FINGERPRINT, now).catch(() => undefined);
      } catch (cause) {
        bb.log.warn(`Peers Plugin Sync's automatic sync failed: ${errorText(cause)}`);
      }
    }
  }

  return {
    status,
    start,
    autoLoop,
    current: () => current,
    lastJob,
  };
}

export type Syncer = ReturnType<typeof createSyncer>;
