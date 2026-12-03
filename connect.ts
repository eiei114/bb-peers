// Connecting two computers with a few clicks. One bb server makes an invite
// code; the other pastes it. Joining runs bb's own machine installer for that
// server (the one `bb machine create --provider manual` prints a command
// for), which leaves this computer the credentials Peers reads. When the
// invite asks for it, the joined server is then asked to join this one the
// same way, so each sees the other's threads.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { Invite, InviteStatus, JoinCheck, JoinJob } from "./contract";
import { asArray, hostOf, remoteRequest, type PeerCredential } from "./remote";
import { findTool } from "./lib/find-tool";

const CODE_PREFIX = "bbpeers1.";
const USER_AGENT = "bb-plugin-peers";
const PLUGIN_ID = "peers";
const COMMAND_WAIT_MS = 20_000;
const INSTALL_TIMEOUT_MS = 20 * 60_000;
const CREDENTIALS_WAIT_MS = 60_000;
const BACK_POLL_MS = 3_000;
const BACK_TIMEOUT_MS = 25 * 60_000;
/** How long after the invite expires the joined computer may still ask to be joined back. */
const BACK_GRACE_MS = 30 * 60_000;
const SWEEP_MS = 60_000;
const LOG_LINES = 40;

interface InvitePayload {
  /** The inviting server's address. */
  u: string;
  /** One-time enrollment secret (bb's X-BB-Enrollment). */
  c: string;
  /** When the secret expires (epoch ms). */
  x: number;
  /** The inviting server's machine name. */
  n: string;
  /** The inviting server's own machine id, to spot a code pasted on the same computer. */
  s: string | null;
  /** One-time token for asking the inviting server to join back, when wanted. */
  t: string | null;
}

interface InviteRecord {
  hostId: string;
  expiresAt: number;
  token: string | null;
}

interface BackRecord {
  hostId: string;
  expiresAt: number;
  used: boolean;
  jobId: string | null;
  /** The computer that asked to be joined back. */
  peerName: string | null;
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/u, "")}`.toLowerCase();
  } catch {
    return url.replace(/\/+$/u, "").toLowerCase();
  }
}

function isLoopback(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/gu, "");
    return host === "localhost" || host === "::1" || host === "0.0.0.0" || host.startsWith("127.");
  } catch {
    return true;
  }
}

export function encodeInvite(payload: InvitePayload): string {
  return CODE_PREFIX + Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function decodeInvite(code: string): InvitePayload {
  const compact = code.replace(/\s+/gu, "");
  const start = compact.indexOf(CODE_PREFIX);
  if (start === -1) throw new Error("That is not a Peers invite code. It starts with bbpeers1.");
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(compact.slice(start + CODE_PREFIX.length), "base64url").toString("utf8"));
  } catch {
    throw new Error("That invite code is incomplete. Copy it again with the Copy button.");
  }
  const value = parsed as Partial<Record<keyof InvitePayload, unknown>>;
  if (
    typeof value.u !== "string" ||
    typeof value.c !== "string" ||
    typeof value.x !== "number" ||
    typeof value.n !== "string" ||
    !/^https?:\/\//u.test(value.u)
  ) {
    throw new Error("That invite code is incomplete. Copy it again with the Copy button.");
  }
  return {
    u: value.u.replace(/\/+$/u, ""),
    c: value.c,
    x: value.x,
    n: value.n,
    s: typeof value.s === "string" ? value.s : null,
    t: typeof value.t === "string" ? value.t : null,
  };
}

/** The secret and address out of the PowerShell enrollment command bb prints. */
function parseEnrollment(windowsCommand: string): { credential: string; serverUrl: string } {
  const header = /'X-BB-Enrollment'\s*=\s*'((?:[^']|'')*)'/u.exec(windowsCommand);
  const url = /\}\s*'((?:[^']|'')*)\/install\.ps1'/u.exec(windowsCommand);
  if (header?.[1] === undefined || url?.[1] === undefined) {
    throw new Error("bb printed an enrollment command Peers cannot read");
  }
  return { credential: header[1].replaceAll("''", "'"), serverUrl: url[1].replaceAll("''", "'").replace(/\/+$/u, "") };
}

// ---- Running bb's machine installer -------------------------------------------

/** PATH for the installer: it needs node and npm, which bb's own processes may not see. */
function installerEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  const dirs: string[] = [];
  if (/^node(\.exe)?$/iu.test(basename(process.execPath))) dirs.push(dirname(process.execPath));
  for (const tool of ["node", "npm"]) {
    const found = findTool(tool, env);
    if (found !== null) dirs.push(dirname(found));
  }
  const key = Object.keys(env).find((name) => name.toUpperCase() === "PATH") ?? "PATH";
  env[key] = [...new Set([...dirs, ...(env[key] ?? "").split(delimiter)])].filter((dir) => dir !== "").join(delimiter);
  return env;
}

function loginShell(): string {
  const candidates = [process.env.SHELL, process.platform === "darwin" ? "/bin/zsh" : "/bin/bash", "/bin/sh"];
  return candidates.find((shell): shell is string => typeof shell === "string" && shell !== "" && existsSync(shell)) ?? "/bin/sh";
}

function stripAnsi(line: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: terminal colour codes
  return line.replace(/\u001b\[[0-9;?]*[A-Za-z]/gu, "").replace(/\r/gu, "").trimEnd();
}

function runProcess(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  onLine: (line: string) => void,
  timeoutMs: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    // Detached on Windows so the machine service it starts is not tied to
    // this plugin's process (and stopped with it).
    const child = spawn(command, args, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform === "win32",
    });
    let last = "";
    const feed = (stream: NodeJS.ReadableStream | null) => {
      let buffer = "";
      stream?.setEncoding("utf8");
      stream?.on("data", (chunk: string) => {
        buffer += chunk;
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const raw of lines) {
          const line = stripAnsi(raw);
          if (line.trim() === "") continue;
          last = line.trim();
          onLine(line);
        }
      });
      stream?.on("end", () => {
        const line = stripAnsi(buffer);
        if (line.trim() !== "") {
          last = line.trim();
          onLine(line);
        }
      });
    };
    feed(child.stdout);
    feed(child.stderr);
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("The installer took too long and was stopped"));
    }, timeoutMs);
    child.on("error", (cause) => {
      clearTimeout(timer);
      reject(new Error(`Could not start the installer: ${errorText(cause)}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`The installer stopped (exit code ${code ?? "?"})${last === "" ? "" : `: ${last}`}`));
    });
  });
}

/** Fetch the enrolled installer for this computer's platform and run it. */
async function runInstaller(invite: InvitePayload, onLine: (line: string) => void): Promise<void> {
  const windows = process.platform === "win32";
  const url = new URL(windows ? "/install.ps1" : "/install.sh", `${invite.u}/`).href;
  onLine(`Downloading the installer from ${hostOf(invite.u)}`);
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { "X-BB-Enrollment": invite.c, "user-agent": USER_AGENT },
      signal: AbortSignal.timeout(60_000),
    });
  } catch (cause) {
    throw new Error(`${hostOf(invite.u)} is unreachable: ${errorText(cause)}`);
  }
  const script = await response.text();
  if (!response.ok) {
    throw new Error(`${hostOf(invite.u)} refused the invite (HTTP ${response.status}): ${script.trim().slice(0, 200)}`);
  }
  const refused = /^throw '((?:[^']|'')*)'/u.exec(script.trim());
  if (refused?.[1] !== undefined) throw new Error(refused[1].replaceAll("''", "'"));
  const dir = await mkdtemp(join(tmpdir(), "bb-peers-join-"));
  const file = join(dir, windows ? "install.ps1" : "install.sh");
  try {
    // Windows PowerShell reads a file without a byte-order mark in the
    // system code page, which garbles the installer it embeds.
    await writeFile(file, windows ? `﻿${script}` : script, { mode: 0o600 });
    if (windows) {
      await runProcess(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file],
        installerEnv(),
        onLine,
        INSTALL_TIMEOUT_MS,
      );
    } else {
      // A login shell, so Homebrew's and similar PATH setup applies.
      await runProcess(loginShell(), ["-l", "-c", 'exec /bin/sh "$0"', file], installerEnv(), onLine, INSTALL_TIMEOUT_MS);
    }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

// ---- Invites, joining, and joining back ------------------------------------------

export interface ConnectDeps {
  /** The servers this computer has joined (read from its machine folders). */
  peers: () => Promise<PeerCredential[]>;
  /** Where those folders are, for messages. */
  dir: string;
  /** Tell open pages the list of servers changed. */
  changed: (serverId: string) => void;
}

export function createConnect(bb: BbPluginApi, deps: ConnectDeps) {
  const jobs = new Map<string, JoinJob>();

  async function self(): Promise<{ hostId: string | null; name: string }> {
    try {
      const hosts = asArray(await bb.sdk.hosts.list(), "hosts");
      const main = hosts.find((host) => host.route === null || host.route === undefined) ?? hosts[0];
      return {
        hostId: typeof main?.id === "string" ? main.id : null,
        name: typeof main?.name === "string" && main.name !== "" ? main.name : "bb",
      };
    } catch {
      return { hostId: null, name: "bb" };
    }
  }

  async function joinedPeer(url: string): Promise<PeerCredential | undefined> {
    const wanted = normalizeUrl(url);
    return (await deps.peers()).find((peer) => normalizeUrl(peer.url) === wanted);
  }

  /** Whether the machine an invite created has connected (it keeps its record when it later goes offline). */
  async function hostJoined(hostId: string): Promise<{ joined: boolean; name: string | null } | null> {
    try {
      const host = (await bb.sdk.hosts.get({ hostId })) as { status?: string; lastSeenAt?: number | null; name?: string };
      const joined = host.status === "connected" || typeof host.lastSeenAt === "number";
      return { joined, name: joined && typeof host.name === "string" ? host.name : null };
    } catch {
      return null;
    }
  }

  /** Remove a machine an invite created and nobody used. */
  async function removeHost(hostId: string): Promise<boolean> {
    try {
      await bb.sdk.hosts.delete({ hostId });
      return true;
    } catch (cause) {
      bb.log.warn(`Peers could not remove the unused invite machine ${hostId}: ${errorText(cause)}`);
      return false;
    }
  }

  async function createInvite(connectBack: boolean): Promise<Invite> {
    const host = await bb.sdk.hosts.experimental_create({ machineProviderId: "manual", inputs: null, wait: false });
    const hostId = host.id;
    const drop = () => removeHost(hostId);
    try {
      let command: Awaited<ReturnType<typeof bb.sdk.hosts.experimental_getEnrollmentCommand>> = null;
      const deadline = Date.now() + COMMAND_WAIT_MS;
      while (command === null && Date.now() < deadline) {
        command = await bb.sdk.hosts.experimental_getEnrollmentCommand({ hostId }).catch(() => null);
        if (command === null) await sleep(300);
      }
      if (command === null) throw new Error("bb did not prepare the new machine's enrollment in time. Try again.");
      const { credential, serverUrl } = parseEnrollment(command.windowsCommand);
      if (isLoopback(serverUrl)) {
        throw new Error(
          "Other computers cannot reach this bb yet. Set up bb connect or Tailscale in Settings → Machines, then try again.",
        );
      }
      const token = connectBack ? randomBytes(24).toString("base64url") : null;
      const record: InviteRecord = { hostId, expiresAt: command.expiresAt, token };
      await bb.storage.kv.set(`invite:${hostId}`, record);
      if (token !== null) {
        const back: BackRecord = { hostId, expiresAt: command.expiresAt, used: false, jobId: null, peerName: null };
        await bb.storage.kv.set(`back:${token}`, back);
      }
      const me = await self();
      const code = encodeInvite({ u: serverUrl, c: credential, x: command.expiresAt, n: me.name, s: me.hostId, t: token });
      return { code, hostId, expiresAt: command.expiresAt, serverUrl };
    } catch (cause) {
      await drop();
      throw cause;
    }
  }

  async function forgetInvite(record: InviteRecord): Promise<void> {
    await bb.storage.kv.delete(`invite:${record.hostId}`).catch(() => undefined);
    if (record.token !== null) await bb.storage.kv.delete(`back:${record.token}`).catch(() => undefined);
  }

  /** Remove an invite nobody used. A machine that already joined is never removed here. */
  async function cancelInvite(hostId: string): Promise<boolean> {
    const record = await bb.storage.kv.get<InviteRecord>(`invite:${hostId}`);
    if (record === undefined) return false;
    const state = await hostJoined(hostId);
    if (state?.joined === true) return false;
    if (!(await removeHost(hostId))) return false;
    await forgetInvite(record);
    return true;
  }

  async function inviteStatus(hostId: string): Promise<InviteStatus> {
    const record = await bb.storage.kv.get<InviteRecord>(`invite:${hostId}`);
    const state = await hostJoined(hostId);
    if (state === null) return { state: "gone", machineName: null, back: null };
    let back: JoinJob | null = null;
    let asked: BackRecord | undefined;
    if (record?.token) {
      const backRecord = await bb.storage.kv.get<BackRecord>(`back:${record.token}`);
      if (backRecord?.used === true) asked = backRecord;
      if (backRecord?.jobId) back = jobs.get(backRecord.jobId) ?? null;
      else if (backRecord?.used === true) {
        // Asked to join back, but this computer had already joined that one.
        back = {
          id: "already",
          serverLabel: state.name ?? "",
          serverUrl: "",
          state: "done",
          install: "skipped",
          back: "off",
          error: null,
          log: [],
        };
      }
    }
    // A computer that had joined before skips joining and only asks to be joined back.
    if (state.joined || asked !== undefined) return { state: "joined", machineName: state.name ?? asked?.peerName ?? null, back };
    if (record === undefined || Date.now() > record.expiresAt) return { state: "expired", machineName: null, back: null };
    return { state: "waiting", machineName: null, back: null };
  }

  /** Remove expired invites nobody used, and forget the records of joined ones once they are done with. */
  async function sweep(): Promise<void> {
    const keys = await bb.storage.kv.list("invite:").catch(() => [] as string[]);
    for (const key of keys) {
      const record = await bb.storage.kv.get<InviteRecord>(key);
      if (record === undefined) continue;
      const state = await hostJoined(record.hostId);
      if (state === null) {
        await forgetInvite(record);
      } else if (!state.joined && Date.now() > record.expiresAt + 60_000) {
        if (await removeHost(record.hostId)) await forgetInvite(record);
      } else if (state.joined && Date.now() > record.expiresAt + BACK_GRACE_MS + BACK_TIMEOUT_MS) {
        await forgetInvite(record);
      }
    }
  }

  async function checkJoin(code: string): Promise<JoinCheck> {
    const invite = decodeInvite(code);
    const me = await self();
    let problem: JoinCheck["problem"] = null;
    if (invite.s !== null && invite.s === me.hostId) problem = "self";
    else if (Date.now() > invite.x) problem = "expired";
    else if ((await joinedPeer(invite.u)) !== undefined) problem = "joined";
    return { serverLabel: invite.n, serverUrl: invite.u, expiresAt: invite.x, connectBack: invite.t !== null, problem };
  }

  function log(job: JoinJob, line: string): void {
    job.log.push(line);
    if (job.log.length > LOG_LINES) job.log.splice(0, job.log.length - LOG_LINES);
  }

  /** Call a Peers rpc on a server this computer has joined. */
  async function callPeer<T>(peer: PeerCredential, method: string, input: unknown): Promise<T> {
    let body: unknown;
    try {
      body = await remoteRequest(peer, "POST", `/api/v1/plugins/${PLUGIN_ID}/rpc/${method}`, input);
    } catch (cause) {
      const message = errorText(cause);
      if (/HTTP 404/u.test(message)) throw new Error(`${hostOf(peer.url)} does not have the Peers plugin (or an older one)`);
      throw cause;
    }
    const answer = body as { ok?: unknown; result?: unknown; error?: { message?: unknown } } | null;
    if (answer?.ok === true) return answer.result as T;
    const message = typeof answer?.error?.message === "string" ? answer.error.message : "no answer";
    throw new Error(`${hostOf(peer.url)}: ${message}`);
  }

  /** Have the server this computer just joined join this one too. */
  async function joinBack(job: JoinJob, peer: PeerCredential, token: string): Promise<void> {
    job.back = "running";
    const mine = await createInvite(false);
    let answer: { jobId: string | null; already: boolean };
    try {
      answer = await callPeer(peer, "peer_join", { code: mine.code, token });
    } catch (cause) {
      await cancelInvite(mine.hostId);
      throw cause;
    }
    if (answer.already || answer.jobId === null) {
      await cancelInvite(mine.hostId);
      job.back = "already";
      return;
    }
    const deadline = Date.now() + BACK_TIMEOUT_MS;
    for (;;) {
      await sleep(BACK_POLL_MS);
      if ((await hostJoined(mine.hostId))?.joined === true) {
        job.back = "done";
        return;
      }
      let remote: JoinJob | null | undefined;
      try {
        remote = (await callPeer<{ job: JoinJob | null }>(peer, "join_status", { jobId: answer.jobId })).job;
      } catch {
        remote = undefined; // a hiccup; ask again
      }
      if (remote === null || remote?.state === "failed") {
        await cancelInvite(mine.hostId);
        throw new Error(
          remote?.error
            ? `${job.serverLabel} could not connect back: ${remote.error}`
            : `${job.serverLabel} stopped connecting back`,
        );
      }
      if (remote?.state === "done") {
        job.back = "done";
        return;
      }
      if (Date.now() > deadline) {
        await cancelInvite(mine.hostId);
        throw new Error(`${job.serverLabel} took too long to connect back`);
      }
    }
  }

  async function runJoin(job: JoinJob, invite: InvitePayload): Promise<void> {
    try {
      let peer = await joinedPeer(invite.u);
      if (peer !== undefined) {
        job.install = "skipped";
      } else {
        await runInstaller(invite, (line) => log(job, line));
        const deadline = Date.now() + CREDENTIALS_WAIT_MS;
        while (peer === undefined && Date.now() < deadline) {
          peer = await joinedPeer(invite.u);
          if (peer === undefined) await sleep(1_000);
        }
        if (peer === undefined) {
          throw new Error(`The installer finished, but no credentials for ${hostOf(invite.u)} appeared in ${deps.dir}`);
        }
        job.install = "done";
        deps.changed(peer.id);
      }
      if (invite.t !== null) {
        try {
          await joinBack(job, peer, invite.t);
          deps.changed(peer.id);
        } catch (cause) {
          job.back = "failed";
          job.error = errorText(cause);
        }
      }
      job.state = "done";
    } catch (cause) {
      job.state = "failed";
      if (job.install === "running") job.install = "failed";
      job.error = errorText(cause);
    }
  }

  function startJoin(invite: InvitePayload): JoinJob {
    const running = [...jobs.values()].find(
      (job) => job.state === "running" && normalizeUrl(job.serverUrl) === normalizeUrl(invite.u),
    );
    if (running !== undefined) return running;
    const job: JoinJob = {
      id: `join_${randomBytes(8).toString("hex")}`,
      serverLabel: invite.n,
      serverUrl: invite.u,
      state: "running",
      install: "running",
      back: invite.t === null ? "off" : "waiting",
      error: null,
      log: [],
    };
    jobs.set(job.id, job);
    void runJoin(job, invite);
    return job;
  }

  async function join(code: string): Promise<JoinJob> {
    const invite = decodeInvite(code);
    const check = await checkJoin(code);
    if (check.problem === "self") throw new Error("This invite was made on this computer. Paste it on the other one.");
    if (check.problem === "expired") throw new Error("This invite has expired. Make a new one.");
    return startJoin(invite);
  }

  /**
   * The computer this one invited asks to be joined back. The token came in
   * the invite code, which the person made here with "both ways" on; the
   * caller has joined this server with it or had joined it before.
   */
  async function peerJoin(code: string, token: string): Promise<{ jobId: string | null; already: boolean }> {
    const record = await bb.storage.kv.get<BackRecord>(`back:${token}`);
    if (record === undefined || record.used) throw new Error("This request to connect back is not valid");
    if (Date.now() > record.expiresAt + BACK_GRACE_MS) throw new Error("This request to connect back has expired");
    const invite = decodeInvite(code);
    const used: BackRecord = { ...record, used: true, peerName: invite.n };
    if ((await joinedPeer(invite.u)) !== undefined) {
      await bb.storage.kv.set(`back:${token}`, used);
      return { jobId: null, already: true };
    }
    const job = startJoin({ ...invite, t: null });
    await bb.storage.kv.set(`back:${token}`, { ...used, jobId: job.id } satisfies BackRecord);
    return { jobId: job.id, already: false };
  }

  return {
    handlers: {
      invite_create: ({ connectBack }: { connectBack: boolean }) => createInvite(connectBack),
      invite_status: ({ hostId }: { hostId: string }) => inviteStatus(hostId),
      invite_cancel: async ({ hostId }: { hostId: string }) => ({ ok: await cancelInvite(hostId) }),
      join_check: ({ code }: { code: string }) => checkJoin(code),
      join_start: ({ code }: { code: string }) => join(code),
      join_status: async ({ jobId }: { jobId: string }) => ({ job: jobs.get(jobId) ?? null }),
      peer_join: ({ code, token }: { code: string; token: string }) => peerJoin(code, token),
    },
    /** Background upkeep: expired invites. */
    async run(signal: AbortSignal): Promise<void> {
      while (!signal.aborted) {
        await sweep().catch(() => undefined);
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, SWEEP_MS);
          signal.addEventListener("abort", () => {
            clearTimeout(timer);
            resolve();
          }, { once: true });
        });
      }
    },
  };
}
