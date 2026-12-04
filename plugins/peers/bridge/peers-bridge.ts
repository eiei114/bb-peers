// The Peers provider bridge. A thread on the "Peers" provider is an ordinary
// local bb thread whose agent runs on a peer server: thread/start creates (or
// binds to) a thread there, turn/start sends the message there, and a
// follower polls that thread's events and replays them here as deltas. The
// peer's approvals and questions come back as this thread's own requests.
//
// The bridge runs on this machine's host daemon and reads the same
// ~/.bb-machines credentials as the server side of the plugin. Credentials
// never travel in provider options or deltas.
import {
  BRIDGE_INBOUND_REQUEST_METHODS,
  BRIDGE_JSON_RPC_ERRORS,
  BRIDGE_NOTIFICATION_METHODS,
  BRIDGE_REQUEST_METHODS,
  PROVIDER_BRIDGE_PROTOCOL_VERSION,
  THREAD_DELTA_GRAMMAR_V3,
  THREAD_DELTA_NOTIFICATION_METHOD,
  createBridgeIo,
  experimental_defineProviderBridge,
  mimeTypeFromExtension,
  runBridgeRequest,
  threadDeltaSchema,
  threadResumeParamsSchema,
  threadStartParamsSchema,
  threadStopParamsSchema,
  turnStartParamsSchema,
  turnSteerParamsSchema,
  type PromptInput,
  type ThreadDelta,
} from "@get-bb/plugin-sdk/provider-bridge";
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { displayName, extractVideoFrames, isVideo } from "../lib/video-frames";
import {
  asArray,
  discoverPeers,
  hostOf,
  machinesDir,
  remoteRequest,
  spawnedThreadId,
  toExecutionOptions,
  unwrapThread,
  uploadAttachment,
  type PeerCredential,
} from "../remote";
import { inputText, isObject, newTranslator, toRemoteEvent, translate, type Json, type Translator } from "./mapping";
import {
  AUTO_MODEL_ID,
  PEERS_PROVIDER_ID,
  PERSONAL_PROJECT_ID,
  decodeProviderThreadId,
  decodeTarget,
  encodeProviderThreadId,
  encodeTarget,
  matchProject,
  parseAttachMessage,
  type PeerTarget,
} from "./target";

interface SessionProject {
  name: string;
  gitRemote?: string;
  /** The local thread is in bb's personal project, so the peer's personal project takes it. */
  personal?: boolean;
}

const ACTIVE_POLL_MS = 700;
const IDLE_POLL_MS = 2_000;
const MAX_BACKOFF_MS = 30_000;
const EVENT_PAGE = 100;
const STOP_SETTLE_MS = 15_000;
const MODEL_CACHE_MS = 5 * 60_000;
const SAVED_SESSION_TTL_MS = 60 * 24 * 60 * 60_000;

type JsonRpcId = string | number;

const io = createBridgeIo<Json>();

const LOG_MAX_BYTES = 512 * 1024;

/** To stderr, and to bridge.log in the bridge's data folder, which bb does not otherwise keep. */
function log(message: string): void {
  const line = `[peers] ${message}\n`;
  process.stderr.write(line);
  if (dataDir === null) return;
  try {
    const file = join(dataDir, "bridge.log");
    let size = 0;
    try {
      size = statSync(file).size;
    } catch {
      // not there yet
    }
    if (size > LOG_MAX_BYTES) writeFileSync(file, "");
    appendFileSync(file, `${new Date().toISOString()} ${line}`);
  } catch {
    // logging must never break the bridge
  }
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

class BridgeFailure extends Error {
  constructor(
    message: string,
    readonly code: number = BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
  ) {
    super(message);
  }
}

function notify(method: string, params: Json): void {
  io.send({ jsonrpc: "2.0", method, params });
}

/** Send deltas, dropping (and logging) any this bb's grammar refuses. */
function emit(threadId: string, deltas: readonly ThreadDelta[]): void {
  const valid: ThreadDelta[] = [];
  for (const delta of deltas) {
    const parsed = threadDeltaSchema.safeParse(delta);
    if (parsed.success) {
      valid.push(parsed.data);
    } else {
      log(`dropped ${delta.kind} delta: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`);
    }
  }
  if (valid.length > 0) notify(THREAD_DELTA_NOTIFICATION_METHOD, { threadId, deltas: valid });
}

// ---- Requests to the runtime (interactions) ---------------------------------

let requestCounter = 0;
const runtimeRequests = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();

function requestRuntime(method: string, params: Json): { id: string; answer: Promise<unknown> } {
  requestCounter += 1;
  const id = `peers-req-${requestCounter}`;
  const answer = new Promise<unknown>((resolveAnswer, reject) => {
    runtimeRequests.set(id, { resolve: resolveAnswer, reject });
  });
  io.send({ jsonrpc: "2.0", id, method, params });
  return { id, answer };
}

function withdrawRequest(id: string): void {
  if (!runtimeRequests.delete(id)) return;
  notify(BRIDGE_NOTIFICATION_METHODS.requestCancelled, { requestId: id });
}

function handleResponse(message: Json): void {
  const id = message.id;
  if (typeof id !== "string") return;
  const waiting = runtimeRequests.get(id);
  if (waiting === undefined) return;
  runtimeRequests.delete(id);
  if (message.error !== undefined) {
    const error = isObject(message.error) ? str(message.error.message) : undefined;
    waiting.reject(new Error(error ?? "bb did not answer the request"));
  } else {
    waiting.resolve(message.result);
  }
}

// ---- Saved follow positions ---------------------------------------------------

interface SavedSession {
  lastSeq: number;
  savedAt: number;
}

let dataDir: string | null = null;
let tempDir: string | null = null;
let saved: Record<string, SavedSession> = {};
let saveTimer: ReturnType<typeof setTimeout> | null = null;

function loadSaved(): void {
  if (dataDir === null) return;
  try {
    const value: unknown = JSON.parse(readFileSync(join(dataDir, "sessions.json"), "utf8"));
    if (!isObject(value)) return;
    const now = Date.now();
    for (const [key, entry] of Object.entries(value)) {
      if (!isObject(entry) || typeof entry.lastSeq !== "number") continue;
      const savedAt = typeof entry.savedAt === "number" ? entry.savedAt : now;
      if (now - savedAt > SAVED_SESSION_TTL_MS) continue;
      saved[key] = { lastSeq: entry.lastSeq, savedAt };
    }
  } catch {
    saved = {};
  }
}

function writeSaved(): void {
  saveTimer = null;
  if (dataDir === null) return;
  try {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "sessions.json"), `${JSON.stringify(saved)}\n`);
  } catch (cause) {
    log(`could not save follow positions: ${errorText(cause)}`);
  }
}

function remember(session: Session): void {
  if (session.remoteThreadId === null || session.lastSeq === null) return;
  saved[providerThreadIdOf(session)] = { lastSeq: session.lastSeq, savedAt: Date.now() };
  if (saveTimer === null) saveTimer = setTimeout(writeSaved, 500);
}

// ---- Peers ----------------------------------------------------------------------

let peersDir = machinesDir();

function applyProviderOptions(options: unknown): { projectName?: string; projectGitRemote?: string; personal: boolean } {
  const value = isObject(options) ? options : {};
  const dir = str(value.machinesDir);
  peersDir = machinesDir(dir);
  return {
    projectName: str(value.projectName),
    projectGitRemote: str(value.projectGitRemote),
    personal: value.projectPersonal === true,
  };
}

async function findPeer(serverId: string): Promise<PeerCredential> {
  const peer = (await discoverPeers(peersDir)).find((candidate) => candidate.id === serverId);
  if (peer === undefined) {
    throw new BridgeFailure(`This machine has not joined ${serverId}, so Peers cannot reach it.`);
  }
  return peer;
}

async function defaultPeer(): Promise<PeerCredential> {
  const [first] = await discoverPeers(peersDir);
  if (first === undefined) {
    throw new BridgeFailure(
      "This machine has not joined another bb server. On the other bb, run `bb machine create --provider manual` and run the printed command here.",
    );
  }
  return first;
}

// ---- Sessions -------------------------------------------------------------------

interface Session {
  threadId: string;
  serverId: string;
  remoteThreadId: string | null;
  peer: PeerCredential | null;
  cwd: string;
  project: SessionProject;
  remoteProjectId: string | null;
  remoteProviderId: string | null;
  /** Last peer event seq replayed here; null until it is known. */
  lastSeq: number | null;
  tr: Translator;
  timer: ReturnType<typeof setTimeout> | null;
  polling: Promise<void> | null;
  sending: number;
  closed: boolean;
  failures: number;
  /** The next poll replays the peer thread's history quietly. */
  catchUp: boolean;
  /** Pending peer interactions raised here: peer interaction id → runtime request id. */
  interactions: Map<string, string>;
  /** Peer interactions bb refused to show; the Peers page still can. */
  refused: Set<string>;
  /** The user's shell environment as bb resolved it, for tools this bridge runs. */
  envVars: Record<string, string> | null;
}

const sessions = new Map<string, Session>();

function newSession(args: {
  threadId: string;
  serverId: string;
  remoteThreadId: string | null;
  cwd: string;
  project: SessionProject;
}): Session {
  return {
    ...args,
    peer: null,
    remoteProjectId: null,
    remoteProviderId: null,
    lastSeq: null,
    tr: newTranslator(),
    timer: null,
    polling: null,
    sending: 0,
    closed: false,
    failures: 0,
    catchUp: false,
    interactions: new Map(),
    refused: new Set(),
    envVars: null,
  };
}

function providerThreadIdOf(session: Session): string {
  return encodeProviderThreadId(session.serverId, session.remoteThreadId, session.threadId);
}

function threadPath(session: Session, rest = ""): string {
  if (session.remoteThreadId === null) throw new BridgeFailure("This thread has not started on the peer yet");
  return `/api/v1/threads/${encodeURIComponent(session.remoteThreadId)}${rest}`;
}

async function sessionPeer(session: Session): Promise<PeerCredential> {
  if (session.peer === null) session.peer = await findPeer(session.serverId);
  return session.peer;
}

/** The peer thread's project and agent, read once per session. */
async function describeRemote(session: Session, peer: PeerCredential): Promise<void> {
  if (session.remoteProjectId !== null && session.remoteProviderId !== null) return;
  const thread = unwrapThread(await remoteRequest(peer, "GET", threadPath(session)));
  session.remoteProjectId = str(thread.projectId) ?? null;
  session.remoteProviderId = str(thread.providerId) ?? null;
}

async function currentSeq(session: Session, peer: PeerCredential): Promise<number> {
  const body = await remoteRequest(peer, "GET", `${threadPath(session, "/timeline")}?segmentLimit=1&deferContent=true`);
  const maxSeq = isObject(body) ? body.maxSeq : undefined;
  return typeof maxSeq === "number" ? maxSeq : 0;
}

function openSession(session: Session): void {
  sessions.set(session.threadId, session);
  notify(BRIDGE_NOTIFICATION_METHODS.threadIdentity, {
    threadId: session.threadId,
    providerThreadId: providerThreadIdOf(session),
  });
  emit(session.threadId, [{ kind: "session.reset" }]);
}

function closeSession(session: Session): void {
  session.closed = true;
  if (session.timer !== null) clearTimeout(session.timer);
  session.timer = null;
  for (const requestId of session.interactions.values()) withdrawRequest(requestId);
  session.interactions.clear();
  remember(session);
  if (sessions.get(session.threadId) === session) sessions.delete(session.threadId);
}

// ---- Following the peer thread ----------------------------------------------------

function schedule(session: Session, delayMs?: number): void {
  if (session.closed || session.remoteThreadId === null) return;
  if (session.timer !== null) clearTimeout(session.timer);
  const busy =
    session.tr.openTurn !== null || session.tr.pendingTexts.length > 0 || session.interactions.size > 0;
  const wait =
    delayMs ??
    (session.failures > 0
      ? Math.min(MAX_BACKOFF_MS, IDLE_POLL_MS * 2 ** session.failures)
      : busy
        ? ACTIVE_POLL_MS
        : IDLE_POLL_MS);
  session.timer = setTimeout(() => {
    session.timer = null;
    void poll(session);
  }, wait);
}

function poll(session: Session): Promise<void> {
  if (session.polling !== null) return session.polling;
  if (session.closed || session.remoteThreadId === null) return Promise.resolve();
  if (session.timer !== null) {
    clearTimeout(session.timer);
    session.timer = null;
  }
  const run = (async () => {
    try {
      await drain(session);
      session.failures = 0;
    } catch (cause) {
      session.failures = Math.min(session.failures + 1, 5);
      if (session.failures === 1) log(`following ${providerThreadIdOf(session)} failed: ${errorText(cause)}`);
    } finally {
      session.polling = null;
      if (session.sending === 0) schedule(session);
    }
  })();
  session.polling = run;
  return run;
}

async function drain(session: Session): Promise<void> {
  const peer = await sessionPeer(session);
  await describeRemote(session, peer);
  if (session.lastSeq === null) session.lastSeq = session.catchUp ? 0 : await currentSeq(session, peer);
  const catchUp = session.catchUp;
  if (catchUp) session.tr.catchUpUntil = Number.MAX_SAFE_INTEGER;
  for (let page = 0; page < 200; page += 1) {
    const query = `?afterSeq=${session.lastSeq}&limit=${EVENT_PAGE}`;
    const events = asArray(await remoteRequest(peer, "GET", `${threadPath(session, "/events")}${query}`));
    if (session.closed) return;
    const deltas: ThreadDelta[] = [];
    for (const raw of events) {
      const event = toRemoteEvent(raw);
      if (event === null || event.seq <= session.lastSeq) continue;
      deltas.push(...translate(session.tr, event));
      session.lastSeq = event.seq;
    }
    emit(session.threadId, deltas);
    if (events.length < EVENT_PAGE) break;
  }
  if (catchUp) {
    session.catchUp = false;
    session.tr.catchUpUntil = session.lastSeq;
    session.tr.interactionsChanged = true;
    const first = session.tr.firstTurn;
    if (first !== null && first.keepPeerText && session.tr.openTurn === null) {
      // A peer thread with no turn yet: settle the attach message on its own.
      session.tr.firstTurn = null;
      emit(session.threadId, [
        ...(first.clientRequestId === null
          ? []
          : [{ kind: "input.accepted" as const, clientRequestId: first.clientRequestId as never }]),
        { kind: "turn.open" },
        { kind: "turn.boundary", status: "completed" },
      ]);
    }
  }
  remember(session);
  if (session.tr.interactionsChanged) {
    session.tr.interactionsChanged = false;
    await syncInteractions(session, peer);
  }
}

// ---- Interactions -------------------------------------------------------------------

async function syncInteractions(session: Session, peer: PeerCredential): Promise<void> {
  const list = asArray(await remoteRequest(peer, "GET", threadPath(session, "/interactions")), "interactions");
  const open = new Set<string>();
  for (const item of list) {
    const id = str(item.id);
    const payload = isObject(item.payload) ? item.payload : null;
    if (id === undefined || item.status !== "pending" || payload === null || typeof payload.kind !== "string") continue;
    open.add(id);
    if (session.interactions.has(id) || session.refused.has(id)) continue;
    // The local turn is the current one; the runtime maps the approval
    // subject's item id (the peer's) to the local item.
    const { id: requestId, answer } = requestRuntime(BRIDGE_INBOUND_REQUEST_METHODS.interactionRequest, {
      providerThreadId: providerThreadIdOf(session),
      threadId: session.threadId,
      turnId: null,
      payload,
    });
    session.interactions.set(id, requestId);
    answer.then(
      async (result) => {
        if (session.interactions.get(id) !== requestId) return;
        session.interactions.delete(id);
        try {
          await resolveRemote(session, peer, id, result);
        } catch (cause) {
          log(`answering ${id} on the peer failed: ${errorText(cause)}`);
          emit(session.threadId, [
            { kind: "provider.warning", message: `Peers could not send that answer: ${errorText(cause)}` } as never,
          ]);
        }
        void poll(session);
      },
      (cause: unknown) => {
        // bb stopped waiting or refused the request; the Peers page can still answer it.
        if (session.interactions.get(id) === requestId) session.interactions.delete(id);
        session.refused.add(id);
        log(`bb did not take ${id}: ${errorText(cause)}`);
      },
    );
  }
  for (const [id, requestId] of session.interactions) {
    if (open.has(id)) continue;
    // Answered on the peer (or there it stopped waiting).
    session.interactions.delete(id);
    withdrawRequest(requestId);
  }
}

async function resolveRemote(session: Session, peer: PeerCredential, interactionId: string, result: unknown) {
  const value = isObject(result) && isObject(result.resolution) ? result.resolution : result;
  if (!isObject(value)) throw new Error("bb sent no answer");
  // bb requires grantedPermissions on allow decisions, null when nothing is granted.
  const body =
    typeof value.decision === "string" && value.decision !== "deny"
      ? { ...value, grantedPermissions: value.grantedPermissions ?? null }
      : value;
  await remoteRequest(
    peer,
    "POST",
    threadPath(session, `/interactions/${encodeURIComponent(interactionId)}/resolve`),
    body,
  );
}

// ---- Input and execution options ------------------------------------------------------

interface CommandOptions {
  model?: string;
  reasoningLevel?: string;
  permissionMode?: string;
  envVars?: Record<string, string>;
}

function commandOptions(options: unknown): CommandOptions {
  const value = isObject(options) ? options : {};
  const envVars = isObject(value.envVars)
    ? Object.fromEntries(Object.entries(value.envVars).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
    : undefined;
  return {
    model: str(value.model),
    reasoningLevel: str(value.reasoningLevel),
    permissionMode: str(value.permissionMode),
    ...(envVars === undefined ? {} : { envVars }),
  };
}

function shellEnv(session: Session): NodeJS.ProcessEnv {
  return session.envVars === null ? process.env : { ...process.env, ...session.envVars };
}

/** The execution fields a peer request takes for this local command. */
function executionFields(session: Session, options: CommandOptions, creating: boolean): Json {
  const out: Json = {};
  const target = decodeTarget(options.model);
  if (target !== null && target.serverId !== session.serverId) {
    throw new BridgeFailure(
      `This thread runs on ${session.serverId}; pick one of that server's models to continue it.`,
      BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
    );
  }
  const sameAgent = target !== null && (creating || session.remoteProviderId === target.providerId);
  if (target !== null && creating) out.providerId = target.providerId;
  if (target !== null && sameAgent) {
    out.model = target.model;
    if (options.reasoningLevel !== undefined) out.reasoningLevel = options.reasoningLevel;
  }
  if (options.permissionMode !== undefined) out.permissionMode = options.permissionMode;
  return out;
}

/** Permission modes each peer agent takes ("<server>|<agent>" → modes), read now and then. */
const permissionModeCache = new Map<string, { at: number; modes: Promise<readonly string[] | null> }>();

function permissionModesOn(peer: PeerCredential, providerId: string): Promise<readonly string[] | null> {
  const key = `${peer.id}|${providerId}`;
  const cached = permissionModeCache.get(key);
  if (cached !== undefined && Date.now() - cached.at < MODEL_CACHE_MS) return cached.modes;
  const modes = remoteRequest(peer, "GET", `/api/v1/system/execution-options?${new URLSearchParams({ providerId })}`).then(
    (body) => {
      const provider = toExecutionOptions(body).providers.find((candidate) => candidate.id === providerId);
      return provider === undefined || provider.permissionModes.length === 0 ? null : provider.permissionModes;
    },
    (cause: unknown) => {
      permissionModeCache.delete(key);
      log(`reading ${providerId}'s permission modes on ${peer.id} failed: ${errorText(cause)}`);
      return null;
    },
  );
  permissionModeCache.set(key, { at: Date.now(), modes });
  return modes;
}

/**
 * Leave out a permission mode the peer's agent does not take (TAKT takes only
 * accept-edits and full, for one), so the peer thread keeps its own instead of
 * refusing the message.
 */
async function fitPermissionMode(fields: Json, peer: PeerCredential, providerId: string | null): Promise<void> {
  const mode = fields.permissionMode;
  if (typeof mode !== "string" || providerId === null) return;
  const modes = await permissionModesOn(peer, providerId);
  if (modes !== null && !modes.includes(mode)) {
    log(`${providerId} on ${peer.id} does not take permission mode ${mode}; the peer thread keeps its own`);
    delete fields.permissionMode;
  }
}

function promptText(input: readonly PromptInput[]): string {
  return input
    .filter((item): item is Extract<PromptInput, { type: "text" }> => item.type === "text")
    .map((item) => item.text)
    .join("\n");
}

async function remoteInputFor(
  session: Session,
  peer: PeerCredential,
  input: readonly PromptInput[],
  projectId: () => Promise<string>,
): Promise<Json[]> {
  const out: Json[] = [];
  for (const item of input) {
    if (item.type === "text") {
      if (item.text.trim() !== "") out.push({ type: "text", text: item.text, mentions: [] });
    } else if (item.type === "image") {
      out.push({ type: "image", url: item.url });
    } else if (item.type === "localImage" || item.type === "localFile") {
      const path = isAbsolute(item.path) ? item.path : resolve(session.cwd, item.path);
      const record = item as unknown as Json;
      const name = displayName(str(record.name) ?? basename(path));
      const mimeType =
        str(record.mimeType) ??
        mimeTypeFromExtension(path) ??
        (item.type === "localImage" ? "image/png" : "application/octet-stream");
      const bytes = await readFile(path);
      out.push(await uploadAttachment(peer, await projectId(), { name, mimeType, dataBase64: bytes.toString("base64") }));
      if (item.type === "localFile" && isVideo(name, mimeType)) {
        // Send stills too, so the peer's agent can see the video without
        // playing it.
        const stills = await extractVideoFrames(path, name, tempDir ?? tmpdir(), shellEnv(session));
        if (stills !== null) {
          for (const frame of stills.frames) out.push(await uploadAttachment(peer, await projectId(), frame));
          out.push({ type: "text", text: stills.note, mentions: [] });
        } else {
          log(`no still frames from ${name}: ffmpeg is missing or could not read it`);
        }
      }
    }
  }
  if (out.length === 0) throw new BridgeFailure("Nothing to send", BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS);
  return out;
}

/** The peer project that matches this thread's local project: same git remote, else same name. */
async function peerProjectFor(session: Session, peer: PeerCredential): Promise<string> {
  if (session.project.personal === true) return PERSONAL_PROJECT_ID;
  const projects = asArray(await remoteRequest(peer, "GET", "/api/v1/projects"), "projects");
  const match = matchProject(projects, { name: session.project.name, gitRemoteUrl: session.project.gitRemote });
  const id = match === undefined ? undefined : str(match.id);
  if (id === undefined) {
    throw new BridgeFailure(
      `${hostOf(peer.url)} has no project for "${session.project.name}". Add the same repository as a project there first.`,
    );
  }
  return id;
}

/** Start the peer thread with the local thread's first message. */
async function createRemoteThread(
  session: Session,
  input: readonly PromptInput[],
  options: CommandOptions,
  clientRequestId: string | null,
): Promise<void> {
  const peer = await sessionPeer(session);
  const projectId = await peerProjectFor(session, peer);
  const fields = executionFields(session, options, true);
  await fitPermissionMode(fields, peer, decodeTarget(options.model)?.providerId ?? null);
  const remoteInput = await remoteInputFor(session, peer, input, async () => projectId);
  const body = await remoteRequest(peer, "POST", "/api/v1/threads", {
    projectId,
    environment: { type: "project-default" },
    input: remoteInput,
    origin: "sdk",
    originKind: null,
    startedOnBehalfOf: null,
    ...fields,
  });
  session.remoteThreadId = spawnedThreadId(body);
  session.remoteProjectId = projectId;
  session.remoteProviderId = decodeTarget(options.model)?.providerId ?? null;
  session.lastSeq = 0;
  session.tr.firstTurn = { clientRequestId, keepPeerText: false };
}

/**
 * Bind to an existing peer thread instead of starting one (a mirror). The
 * next poll replays its history quietly, then follows it.
 */
async function attachRemote(
  session: Session,
  attach: { serverId: string; remoteThreadId: string },
  clientRequestId: string | null,
): Promise<void> {
  session.serverId = attach.serverId;
  session.peer = null;
  session.remoteThreadId = attach.remoteThreadId;
  try {
    await describeRemote(session, await sessionPeer(session));
  } catch (cause) {
    session.remoteThreadId = null;
    throw cause;
  }
  session.catchUp = true;
  session.lastSeq = null;
  // The hidden attach message settles into the peer thread's first turn as
  // its history replays, so the mirror shows no empty turn of its own.
  session.tr.firstTurn = { clientRequestId, keepPeerText: true };
}

/** Send a follow-up (or a steer) to the peer thread. */
async function sendRemote(
  session: Session,
  input: readonly PromptInput[],
  options: CommandOptions,
  clientRequestId: string,
  mode: "auto" | "steer-if-active",
): Promise<void> {
  const peer = await sessionPeer(session);
  const fields = executionFields(session, options, false);
  if (typeof fields.permissionMode === "string") {
    await describeRemote(session, peer).catch((cause: unknown) => log(`reading the peer thread failed: ${errorText(cause)}`));
  }
  await fitPermissionMode(fields, peer, session.remoteProviderId);
  session.sending += 1;
  try {
    // A poll that reads the peer's copy of this message before it is
    // registered would show it as typed on the peer.
    if (session.polling !== null) await session.polling.catch(() => undefined);
    if (session.timer !== null) {
      clearTimeout(session.timer);
      session.timer = null;
    }
    const remoteInput = await remoteInputFor(session, peer, input, async () => {
      await describeRemote(session, peer);
      if (session.remoteProjectId === null) throw new BridgeFailure("The peer thread has no project for attachments");
      return session.remoteProjectId;
    });
    const entry = { text: inputText(remoteInput), clientRequestId };
    session.tr.pendingTexts.push(entry);
    try {
      await remoteRequest(peer, "POST", threadPath(session, "/send"), { input: remoteInput, mode, ...fields });
    } catch (cause) {
      const index = session.tr.pendingTexts.indexOf(entry);
      if (index !== -1) session.tr.pendingTexts.splice(index, 1);
      throw cause;
    }
  } finally {
    session.sending -= 1;
  }
  void poll(session);
}

// ---- Models ---------------------------------------------------------------------------

interface ModelEntry {
  id: string;
  model: string;
  displayName: string;
  description: string;
  supportedReasoningEfforts: { reasoningEffort: string; description: string }[];
  defaultReasoningEffort: string;
  isDefault: boolean;
}

const AUTO_MODEL: ModelEntry = {
  id: AUTO_MODEL_ID,
  model: AUTO_MODEL_ID,
  displayName: "Peer default",
  description: "The first joined server's default agent and model.",
  supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Medium" }],
  defaultReasoningEffort: "medium",
  isDefault: true,
};

let modelCache: { at: number; models: ModelEntry[] } | null = null;

function effortLabel(effort: string): string {
  return effort === "" ? "Default" : `${effort.charAt(0).toUpperCase()}${effort.slice(1)}`;
}

async function listModels(): Promise<ModelEntry[]> {
  if (modelCache !== null && Date.now() - modelCache.at < MODEL_CACHE_MS) return modelCache.models;
  const models: ModelEntry[] = [];
  for (const peer of await discoverPeers(peersDir)) {
    try {
      const hosts = asArray(await remoteRequest(peer, "GET", "/api/v1/hosts"), "hosts");
      const main = hosts.find((host) => host.route === null || host.route === undefined) ?? hosts[0];
      const label = str(main?.name) ?? hostOf(peer.url);
      const hostId = str(main?.id);
      const query = (providerId?: string) => {
        const params = new URLSearchParams();
        if (hostId !== undefined) params.set("hostId", hostId);
        if (providerId !== undefined) params.set("providerId", providerId);
        return `/api/v1/system/execution-options?${params}`;
      };
      const overview = toExecutionOptions(await remoteRequest(peer, "GET", query()));
      for (const provider of overview.providers) {
        if (!provider.available || provider.id === PEERS_PROVIDER_ID || provider.id === "") continue;
        const options = toExecutionOptions(await remoteRequest(peer, "GET", query(provider.id)));
        for (const model of options.models) {
          if (model.id === "") continue;
          const efforts = model.reasoningEfforts.length > 0 ? model.reasoningEfforts : ["medium"];
          const id = encodeTarget({ serverId: peer.id, providerId: provider.id, model: model.id } satisfies PeerTarget);
          models.push({
            id,
            model: id,
            displayName: `${label} · ${provider.displayName} · ${model.displayName || model.id}`,
            description: `Runs on ${label} with ${provider.displayName}.`,
            supportedReasoningEfforts: efforts.map((effort) => ({ reasoningEffort: effort, description: effortLabel(effort) })),
            defaultReasoningEffort:
              model.defaultReasoningEffort !== null && efforts.includes(model.defaultReasoningEffort)
                ? model.defaultReasoningEffort
                : (efforts[0] as string),
            isDefault: model.isDefault && !models.some((entry) => entry.isDefault),
          });
        }
      }
    } catch (cause) {
      log(`listing ${peer.id}'s models failed: ${errorText(cause)}`);
    }
  }
  if (models.length === 0) return [AUTO_MODEL];
  if (!models.some((entry) => entry.isDefault)) (models[0] as ModelEntry).isDefault = true;
  modelCache = { at: Date.now(), models };
  return models;
}

// ---- Request handlers -----------------------------------------------------------------

type Handler = (id: JsonRpcId, params: unknown) => Promise<void>;

function parse<T>(schema: { safeParse: (value: unknown) => { success: true; data: T } | { success: false; error: { issues: unknown } } }, method: string, params: unknown): T {
  const parsed = schema.safeParse(params);
  if (!parsed.success) {
    throw new BridgeFailure(`Invalid params for ${method}`, BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS);
  }
  return parsed.data;
}

function projectOf(cwd: string, providerOptions: unknown): SessionProject {
  const { projectName, projectGitRemote, personal } = applyProviderOptions(providerOptions);
  return {
    name: projectName ?? basename(cwd),
    ...(projectGitRemote === undefined ? {} : { gitRemote: projectGitRemote }),
    ...(personal ? { personal } : {}),
  };
}

const handlers: Record<string, Handler> = {
  [BRIDGE_REQUEST_METHODS.initialize]: async (id) => {
    io.sendResult(id, {
      protocolVersion: PROVIDER_BRIDGE_PROTOCOL_VERSION,
      capabilities: {
        grammarVersions: [THREAD_DELTA_GRAMMAR_V3, THREAD_DELTA_GRAMMAR_V3],
        sessionRestore: true,
        threadArchive: false,
        threadRename: false,
        threadGoalClear: false,
        fork: "none",
        approvalEnforcedBy: "provider",
        steerMode: "inject",
      },
    });
  },

  [BRIDGE_REQUEST_METHODS.modelList]: async (id) => {
    const models = await listModels();
    io.sendResult(id, { models, selectedOnlyModels: [] });
  },

  [BRIDGE_REQUEST_METHODS.providerHealth]: async (id, params) => {
    applyProviderOptions(isObject(params) ? params.providerOptions : undefined);
    const peers = await discoverPeers(peersDir);
    io.sendResult(id, {
      supported: true,
      health: {
        status: peers.length > 0 ? "ready" : "not_installed",
        statusMessage:
          peers.length > 0
            ? `Joined ${peers.map((peer) => hostOf(peer.url)).join(", ")}`
            : "This machine has not joined another bb server yet.",
        accountEmail: null,
        planLabel: null,
        installedVersion: null,
        minimumSupportedVersion: null,
        canInstall: false,
        canUpdate: false,
        loginCommand: null,
      },
    });
  },

  [BRIDGE_REQUEST_METHODS.threadStart]: async (id, raw) => {
    const params = parse(threadStartParamsSchema, BRIDGE_REQUEST_METHODS.threadStart, raw);
    const options = commandOptions(params.options);
    const project = projectOf(params.cwd, params.options.providerOptions);
    const input = params.input ?? [];
    const attach = parseAttachMessage(promptText(input));
    if (attach !== null) {
      const session = newSession({ threadId: params.threadId, serverId: attach.serverId, remoteThreadId: null, cwd: params.cwd, project });
      session.envVars = options.envVars ?? null;
      await attachRemote(session, attach, null);
      openSession(session);
      io.sendResult(id, { providerThreadId: providerThreadIdOf(session), sessionRestorable: true });
      void poll(session);
      return;
    }
    const target = decodeTarget(options.model);
    const serverId = target?.serverId ?? (await defaultPeer()).id;
    const session = newSession({ threadId: params.threadId, serverId, remoteThreadId: null, cwd: params.cwd, project });
    session.envVars = options.envVars ?? null;
    if (input.length > 0) await createRemoteThread(session, input, options, null);
    openSession(session);
    io.sendResult(id, { providerThreadId: providerThreadIdOf(session), sessionRestorable: true });
    void poll(session);
  },

  [BRIDGE_REQUEST_METHODS.threadResume]: async (id, raw) => {
    const params = parse(threadResumeParamsSchema, BRIDGE_REQUEST_METHODS.threadResume, raw);
    const decoded = decodeProviderThreadId(params.providerThreadId);
    if (decoded === null) {
      throw new BridgeFailure("This is not a Peers thread", BRIDGE_JSON_RPC_ERRORS.SESSION_NOT_RESTORABLE);
    }
    const previous = sessions.get(params.threadId);
    if (previous !== undefined) closeSession(previous);
    const session = newSession({
      threadId: params.threadId,
      serverId: decoded.serverId,
      remoteThreadId: decoded.remoteThreadId,
      cwd: params.cwd,
      project: projectOf(params.cwd, params.options.providerOptions),
    });
    session.envVars = commandOptions(params.options).envVars ?? null;
    // Continue from where this side last followed, so peer activity while
    // no session was bound is replayed; without a record, start at the end.
    session.lastSeq = (saved[providerThreadIdOf(session)] ?? saved[params.providerThreadId])?.lastSeq ?? null;
    openSession(session);
    io.sendResult(id, { providerThreadId: providerThreadIdOf(session), sessionRestorable: true });
    void poll(session);
  },

  [BRIDGE_REQUEST_METHODS.turnStart]: async (id, raw) => {
    const params = parse(turnStartParamsSchema, BRIDGE_REQUEST_METHODS.turnStart, raw);
    const session = sessions.get(params.threadId);
    if (session === undefined) {
      throw new BridgeFailure(
        `No session for thread ${params.threadId}; send thread/start or thread/resume first`,
        BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
      );
    }
    const options = commandOptions(params.options);
    if (options.envVars !== undefined) session.envVars = options.envVars;
    if (session.remoteThreadId === null) {
      // bb starts a thread without input and sends the first message as a
      // turn, so this is where a mirror's attach message arrives.
      const attach = parseAttachMessage(promptText(params.input));
      if (attach !== null) {
        await attachRemote(session, attach, params.clientRequestId);
        notify(BRIDGE_NOTIFICATION_METHODS.threadIdentity, {
          threadId: session.threadId,
          providerThreadId: providerThreadIdOf(session),
        });
        io.sendResult(id, {});
        void poll(session);
        return;
      }
      await createRemoteThread(session, params.input, options, params.clientRequestId);
      notify(BRIDGE_NOTIFICATION_METHODS.threadIdentity, {
        threadId: session.threadId,
        providerThreadId: providerThreadIdOf(session),
      });
      io.sendResult(id, {});
      void poll(session);
      return;
    }
    await sendRemote(session, params.input, options, params.clientRequestId, "auto");
    io.sendResult(id, {});
  },

  [BRIDGE_REQUEST_METHODS.turnSteer]: async (id, raw) => {
    const params = parse(turnSteerParamsSchema, BRIDGE_REQUEST_METHODS.turnSteer, raw);
    const session = sessions.get(params.threadId);
    if (session === undefined || session.remoteThreadId === null || session.tr.openTurn === null) {
      throw new BridgeFailure("No active turn to steer", BRIDGE_JSON_RPC_ERRORS.NO_ACTIVE_TURN);
    }
    const options = commandOptions(params.options);
    if (options.envVars !== undefined) session.envVars = options.envVars;
    await sendRemote(session, params.input, options, params.clientRequestId, "steer-if-active");
    io.sendResult(id, {});
  },

  [BRIDGE_REQUEST_METHODS.threadStop]: async (id, raw) => {
    const params = parse(threadStopParamsSchema, BRIDGE_REQUEST_METHODS.threadStop, raw);
    const session = sessions.get(params.threadId);
    if (session === undefined) {
      io.sendResult(id, {});
      return;
    }
    if (params.intent === "interrupt" && session.remoteThreadId !== null) {
      try {
        const peer = await sessionPeer(session);
        await remoteRequest(peer, "POST", threadPath(session, "/stop"));
        const deadline = Date.now() + STOP_SETTLE_MS;
        while (session.tr.openTurn !== null && Date.now() < deadline) {
          await new Promise((done) => setTimeout(done, ACTIVE_POLL_MS));
          await poll(session);
        }
      } catch (cause) {
        log(`stopping ${providerThreadIdOf(session)} failed: ${errorText(cause)}`);
      }
      const settle: ThreadDelta[] = [];
      if (session.tr.openTurn !== null) {
        settle.push({ kind: "turn.boundary", status: "interrupted" });
        session.tr.openTurn = null;
      } else if (session.tr.pendingTexts.length > 0) {
        // Messages still queued on the peer: settle them here as stopped.
        for (const entry of session.tr.pendingTexts) {
          settle.push({ kind: "input.accepted", clientRequestId: entry.clientRequestId as never });
        }
        settle.push({ kind: "turn.open" }, { kind: "turn.boundary", status: "interrupted" });
        session.tr.pendingTexts = [];
      }
      emit(session.threadId, settle);
    }
    closeSession(session);
    io.sendResult(id, {});
  },
};

// ---- Wiring -----------------------------------------------------------------------------

function sendFailure(id: JsonRpcId, cause: unknown): void {
  const code = cause instanceof BridgeFailure ? cause.code : BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR;
  io.sendError(id, code, errorText(cause));
}

export function handleLine(line: string): void {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (!isObject(message)) return;
  const { id, method, params } = message;
  if (typeof method !== "string") {
    handleResponse(message);
    return;
  }
  if (typeof id !== "string" && typeof id !== "number") return;
  const handler = handlers[method];
  if (handler === undefined) {
    io.sendError(id, BRIDGE_JSON_RPC_ERRORS.METHOD_NOT_FOUND, `Method not found: ${method}`);
    return;
  }
  runBridgeRequest({
    request: { id, method, params },
    sendError: io.sendError,
    handleRequest: async (request) => {
      try {
        await handler(request.id, request.params);
      } catch (cause) {
        sendFailure(request.id, cause);
      }
    },
  });
}

export const experimental_providerBridge = experimental_defineProviderBridge({
  handleLine,
  start(context) {
    dataDir = context.dataDir;
    tempDir = context.tempDir;
    loadSaved();
  },
  onClose() {
    for (const session of [...sessions.values()]) closeSession(session);
    if (saveTimer !== null) {
      clearTimeout(saveTimer);
      writeSaved();
    }
  },
});
