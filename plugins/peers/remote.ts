// Talking to peer bb servers.
//
// A peer is any bb server this machine is enrolled in as an execution machine
// (`bb machine create --provider manual` on that server, then its installer
// here). The installer leaves ~/.bb-machines/<server-host>/config.json (server
// URL and the bb connect machine header) and auth.json (the machine key). The
// bb host daemon uses the same credential for agents' `bb` commands; this
// module uses it to read and drive that server's threads over its HTTP API.
// Credentials never leave the bb server process: RPC results carry no headers
// or keys. A peer reachable several ways (bb connect, Tailscale) is reached by
// whichever answers; see routes.ts.
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExecutionOptions, Indicator, PeerServer, RemoteThread } from "./contract";
import {
  currentRoute,
  readChoice,
  readLearned,
  routeFailed,
  routeFor,
  routeOptions,
  routesFor,
  type PeerRoute,
  type RouteKind,
} from "./routes";

/** Where a peer project is checked out: a machine of that server and a path on it. */
export interface ProjectSource {
  hostId: string;
  machineName: string;
  path: string | null;
  isDefault: boolean;
}

const REQUEST_TIMEOUT_MS = 20_000;
const UPLOAD_TIMEOUT_MS = 120_000;
const CACHE_MS = 60_000;
const USER_AGENT = "bb-plugin-peers";

export interface PeerCredential {
  /** Its folder under the machines folder, named after the address it joined at. */
  id: string;
  /** The address this computer joined it at; names it in messages. */
  url: string;
  /** Every address to try, the joined one first; only the chosen kind's when one is chosen. */
  routes: PeerRoute[];
  /** The peer's bb server id, once learned. */
  serverId: string | null;
  /** The kind of route the person chose; null when Peers picks whichever answers. */
  use: RouteKind | null;
  /** The ways it can be reached, one per kind, to choose from. */
  options: Array<{ kind: RouteKind; name: string }>;
}

const KIND_NAMES: Record<RouteKind, string> = {
  "local-network": "the local network",
  "private-overlay": "Tailscale",
  relay: "bb connect",
  custom: "its own address",
};

/** A peer whose chosen way to reach it is gone has no route; say so instead of "no address". */
function checkRoutes(peer: PeerCredential): void {
  if (peer.routes.length > 0 || peer.use === null) return;
  const name = peer.options.find((option) => option.kind === peer.use)?.name ?? KIND_NAMES[peer.use];
  throw new RemoteError(
    `${hostOf(peer.url)} cannot be reached by ${name} now. Choose Automatic or another way in Peers.`,
    null,
    false,
    false,
  );
}

type Json = Record<string, unknown>;

export function machinesDir(override?: string): string {
  const fromEnv = process.env.BB_PEERS_DIR?.trim();
  return override?.trim() || fromEnv || join(homedir(), ".bb-machines");
}

async function readJson(path: string): Promise<Json | null> {
  try {
    const value: unknown = JSON.parse(await readFile(path, "utf8"));
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

function isObject(value: unknown): value is Json {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Every server this machine has joined, read fresh from disk. */
export async function discoverPeers(dir: string): Promise<PeerCredential[]> {
  let names: string[];
  try {
    names = (await readdir(dir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
  const peers: PeerCredential[] = [];
  for (const name of names.sort()) {
    const config = await readJson(join(dir, name, "config.json"));
    const auth = await readJson(join(dir, name, "auth.json"));
    const url = typeof config?.serverUrl === "string" ? config.serverUrl : null;
    const hostKey = typeof auth?.hostKey === "string" ? auth.hostKey : null;
    if (url === null || hostKey === null) continue;
    const extra: Record<string, string> = {};
    const serverHeaders = config?.serverHeaders;
    if (isObject(serverHeaders)) {
      for (const [key, value] of Object.entries(serverHeaders)) {
        if (typeof value === "string") extra[key.toLowerCase()] = value;
      }
    }
    const joinedUrl = url.replace(/\/+$/u, "");
    const learned = await readLearned(join(dir, name));
    const all = routesFor(joinedUrl, { authorization: `Bearer ${hostKey}`, ...extra }, learned);
    const use = await readChoice(join(dir, name));
    peers.push({
      id: name,
      url: joinedUrl,
      routes: use === null ? all : all.filter((route) => route.kind === use),
      serverId: learned?.serverId ?? null,
      use,
      options: routeOptions(all),
    });
  }
  return peers;
}

export class RemoteError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    /** The route itself failed (no answer, or a gateway said the server is gone), so another may work. */
    readonly routeDown = false,
    /** The request may have reached the server before failing, so sending it again could repeat it. */
    readonly maybeDelivered = true,
    /** The server's own error code ("plugin_not_found", …), when it sent one. */
    readonly code: string | null = null,
  ) {
    super(message);
    this.name = "RemoteError";
  }
}

/** Failures that happen before a request is sent: safe to send it again elsewhere. */
const NOT_SENT = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EADDRNOTAVAIL",
  "UND_ERR_CONNECT_TIMEOUT",
]);

function notSent(cause: unknown): boolean {
  const code = (cause as { cause?: { code?: unknown } } | null)?.cause?.code;
  return typeof code === "string" && (NOT_SENT.has(code) || /^(ERR_TLS|CERT_|UNABLE_TO_|DEPTH_ZERO|SELF_SIGNED)/u.test(code));
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/**
 * Call a peer's API on the route in use. When that route is down and the
 * peer has another, choose again and send it there, unless it may already
 * have arrived (a write that timed out, say).
 */
export async function remoteRequest(
  peer: PeerCredential,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<unknown> {
  checkRoutes(peer);
  const route = await routeFor(peer);
  try {
    return await requestOn(peer, route, method, path, body);
  } catch (cause) {
    if (!(cause instanceof RemoteError) || !cause.routeDown || peer.routes.length < 2) throw cause;
    routeFailed(peer, route);
    if (method !== "GET" && cause.maybeDelivered) throw cause;
    const next = await routeFor(peer);
    if (next.url === route.url) throw cause;
    return requestOn(peer, next, method, path, body);
  }
}

async function requestOn(
  peer: PeerCredential,
  route: PeerRoute,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<unknown> {
  const isForm = body instanceof FormData;
  // The route's headers hold this computer's key (and for bb connect its
  // machine header), so they go only to an HTTPS address and only to it.
  if (!route.url.startsWith("https://")) {
    throw new RemoteError(
      `${hostOf(route.url)} is an address without HTTPS, so Peers does not send this computer's key to it. Connect again over bb connect or Tailscale.`,
      null,
      true,
      false,
    );
  }
  let response: Response;
  try {
    response = await fetch(`${route.url}${path}`, {
      method,
      redirect: "error",
      headers: {
        ...route.headers,
        accept: "application/json",
        "user-agent": USER_AGENT,
        ...(body === undefined || isForm ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(isForm ? UPLOAD_TIMEOUT_MS : REQUEST_TIMEOUT_MS),
    });
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new RemoteError(`${hostOf(peer.url)} is unreachable: ${reason}`, null, true, !notSent(cause));
  }
  if (response.status === 204) return null;
  const text = await response.text();
  if (!response.ok) {
    let detail = text.trim().slice(0, 300);
    let code: string | null = null;
    try {
      const parsed: unknown = JSON.parse(text);
      if (isObject(parsed)) {
        // { message } or { error: "…" }, or a plugin rpc's { ok: false, error: { code, message } }.
        const error = isObject(parsed.error) ? parsed.error : null;
        const message = parsed.message ?? error?.message ?? parsed.error;
        if (typeof message === "string") detail = message;
        if (typeof error?.code === "string") code = error.code;
      }
    } catch {
      // keep the raw text
    }
    // A gateway in front of the server (bb connect, a proxy) answering for a
    // server it cannot reach. 503 means it did not pass the request on.
    const gateway = response.status === 502 || response.status === 503 || response.status === 504;
    if (response.status === 503 && /offline/iu.test(detail)) {
      throw new RemoteError(`${hostOf(peer.url)} is offline (the computer may be asleep)`, 503, true, false);
    }
    throw new RemoteError(
      `${hostOf(peer.url)} answered HTTP ${response.status}${detail === "" ? "" : `: ${detail}`}`,
      response.status,
      gateway,
      response.status !== 503,
      code,
    );
  }
  if (text.trim() === "") return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new RemoteError(`${hostOf(peer.url)} sent a response that is not JSON`, response.status);
  }
}

/** Where to open a peer's change stream: on the route in use. */
export async function webSocketTarget(
  peer: PeerCredential,
): Promise<{ url: string; headers: Record<string, string>; route: PeerRoute }> {
  checkRoutes(peer);
  const route = await routeFor(peer);
  // The stream carries the same key as requests: HTTPS (wss) addresses only.
  if (!route.url.startsWith("https://")) throw new Error(`${hostOf(route.url)} is an address without HTTPS`);
  return { url: `${route.url.replace(/^http/u, "ws")}/ws`, headers: { ...route.headers, "user-agent": USER_AGENT }, route };
}

function str(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function asArray(value: unknown, key?: string): Json[] {
  const list = Array.isArray(value)
    ? value
    : key !== undefined && isObject(value) && Array.isArray(value[key])
      ? (value[key] as unknown[])
      : [];
  return list.filter(isObject);
}

/** A project on a peer server, as Peers needs it. */
export interface PeerProject {
  id: string;
  name: string;
  gitRemoteUrl: string | null;
  sources: ProjectSource[];
}

export interface ServerDirectory {
  label: string | null;
  /** The server's own machine (the one without a route): its projects' folders there are on that computer. */
  mainHostId: string | null;
  machines: Map<string, string>;
  projects: Map<string, PeerProject>;
  fetchedAt: number;
}

/** Remote server facts that change rarely, cached per peer. */
export class DirectoryCache {
  private readonly entries = new Map<string, ServerDirectory>();

  async get(peer: PeerCredential, force = false): Promise<ServerDirectory> {
    const cached = this.entries.get(peer.id);
    if (!force && cached !== undefined && Date.now() - cached.fetchedAt < CACHE_MS) {
      return cached;
    }
    const [hosts, projects] = await Promise.all([
      remoteRequest(peer, "GET", "/api/v1/hosts"),
      remoteRequest(peer, "GET", "/api/v1/projects"),
    ]);
    const machines = new Map<string, string>();
    let label: string | null = null;
    let mainHostId: string | null = null;
    for (const host of asArray(hosts, "hosts")) {
      const id = str(host.id);
      const name = str(host.name);
      if (id === null || name === null) continue;
      machines.set(id, name);
      // The server's own machine has no route; joined machines have one.
      if (label === null && (host.route === null || host.route === undefined)) {
        label = name;
        mainHostId = id;
      }
    }
    const projectMap = new Map<string, PeerProject>();
    for (const project of asArray(projects, "projects")) {
      const id = str(project.id);
      if (id === null) continue;
      const sources = asArray(project.sources, "sources")
        .map((source) => {
          const hostId = str(source.hostId);
          return hostId === null
            ? null
            : {
                hostId,
                machineName: machines.get(hostId) ?? hostId,
                path: str(source.path),
                isDefault: source.isDefault === true,
              };
        })
        .filter((source): source is ProjectSource => source !== null);
      projectMap.set(id, { id, name: str(project.name) ?? id, gitRemoteUrl: str(project.gitRemoteUrl), sources });
    }
    const entry = { label, mainHostId, machines, projects: projectMap, fetchedAt: Date.now() };
    this.entries.set(peer.id, entry);
    return entry;
  }

  peek(peerId: string): ServerDirectory | undefined {
    return this.entries.get(peerId);
  }
}

export function serverInfo(
  peer: PeerCredential,
  directory: ServerDirectory | undefined,
  error: string | null,
  live: boolean,
): PeerServer {
  return {
    id: peer.id,
    label: directory?.label ?? hostOf(peer.url),
    url: peer.url,
    ok: error === null,
    error,
    updates: live ? "live" : "polling",
    route: currentRoute(peer)?.name ?? null,
    routes: peer.options,
    use: peer.use,
  };
}

export function indicatorFor(thread: Json): Indicator {
  const status = str(thread.status) ?? "idle";
  if (thread.hasPendingInteraction === true) return "waiting-for-input";
  if (status === "active" || status === "starting" || status === "stopping" || status === "pending") {
    return "runtime";
  }
  if (str(thread.queuedWork) !== null && thread.queuedWork !== "none") return "queued-waiting";
  const updatedAt = num(thread.updatedAt) ?? 0;
  const lastReadAt = num(thread.lastReadAt) ?? 0;
  const unread = updatedAt > lastReadAt + 1000;
  if (status === "error") return "unread-error";
  return unread ? "unread-success" : "none";
}

export function toRemoteThread(thread: Json, directory: ServerDirectory | undefined): RemoteThread {
  const projectId = str(thread.projectId);
  const hostId = str(thread.environmentHostId);
  const runtime = isObject(thread.runtime) ? thread.runtime : null;
  const failure = runtime?.failure;
  const createdAt = num(thread.createdAt) ?? 0;
  return {
    id: str(thread.id) ?? "",
    title: str(thread.title) ?? str(thread.titleFallback) ?? "Untitled thread",
    status: str(thread.status) ?? "idle",
    indicator: indicatorFor(thread),
    updatedAt: num(thread.updatedAt) ?? num(thread.createdAt) ?? 0,
    activityAt: Math.max(num(thread.latestAttentionAt) ?? 0, createdAt) || (num(thread.updatedAt) ?? 0),
    projectId,
    projectName: projectId === null ? null : (directory?.projects.get(projectId)?.name ?? null),
    providerId: str(thread.providerId),
    hostId,
    machineName: hostId === null ? null : (directory?.machines.get(hostId) ?? null),
    parentThreadId: str(thread.parentThreadId),
    failure:
      typeof failure === "string"
        ? failure
        : isObject(failure)
          ? (str(failure.message) ?? str(failure.kind))
          : null,
    hasPendingInteraction: thread.hasPendingInteraction === true,
    archivedAt: num(thread.archivedAt),
  };
}

export function toExecutionOptions(body: unknown): ExecutionOptions {
  const value = isObject(body) ? body : {};
  const loadError = isObject(value.modelLoadError) ? value.modelLoadError : null;
  return {
    providers: asArray(value.providers).map((provider) => {
      const capabilities = isObject(provider.capabilities) ? provider.capabilities : {};
      return {
        id: str(provider.id) ?? "",
        displayName: str(provider.displayName) ?? str(provider.id) ?? "",
        available: provider.available !== false,
        permissionModes: (Array.isArray(capabilities.permissionModes) ? capabilities.permissionModes : []).filter(
          (mode): mode is string => typeof mode === "string",
        ),
        reasoningLevels: asArray(provider.reasoningLevels).map((level) => ({
          id: str(level.id) ?? "",
          label: str(level.label) ?? str(level.id) ?? "",
        })),
      };
    }),
    models: asArray(value.models).map((model) => ({
      id: str(model.id) ?? str(model.model) ?? "",
      displayName: str(model.displayName) ?? str(model.model) ?? "",
      isDefault: model.isDefault === true,
      reasoningEfforts: (Array.isArray(model.supportedReasoningEfforts) ? model.supportedReasoningEfforts : [])
        .map((effort) => (typeof effort === "string" ? effort : isObject(effort) ? str(effort.id) ?? str(effort.reasoningEffort) : null))
        .filter((effort): effort is string => effort !== null),
      defaultReasoningEffort: str(model.defaultReasoningEffort),
    })),
    permissionCeiling: str(value.permissionCeiling),
    modelLoadError:
      loadError === null ? null : [str(loadError.code), str(loadError.detail)].filter(Boolean).join(": ") || "failed",
  };
}

export function unwrapThread(body: unknown): Json {
  if (isObject(body)) {
    return isObject(body.thread) ? body.thread : body;
  }
  throw new RemoteError("The server returned no thread", null);
}

export function spawnedThreadId(body: unknown): string {
  if (isObject(body)) {
    const thread = isObject(body.thread) ? body.thread : null;
    const id = str(thread?.id) ?? str(body.threadId) ?? str(body.id);
    if (id !== null) return id;
  }
  throw new RemoteError("The server did not say which thread it created", null);
}

/** Upload one file to a remote project's attachments; returns the input item. */
export async function uploadAttachment(
  peer: PeerCredential,
  projectId: string,
  file: { name: string; mimeType: string; dataBase64: string },
): Promise<Json> {
  const bytes = Buffer.from(file.dataBase64, "base64");
  const form = new FormData();
  form.append("file", new Blob([bytes], { type: file.mimeType || "application/octet-stream" }), file.name);
  const body = await remoteRequest(peer, "POST", `/api/v1/projects/${encodeURIComponent(projectId)}/attachments`, form);
  if (!isObject(body) || (body.type !== "localImage" && body.type !== "localFile")) {
    throw new RemoteError(`Uploading ${file.name} returned no attachment`, null);
  }
  const item: Json = { type: body.type, path: body.path };
  for (const key of ["sourceProjectId", "name", "mimeType", "sizeBytes"] as const) {
    if (body[key] !== undefined && body[key] !== null) item[key] = body[key];
  }
  return item;
}
