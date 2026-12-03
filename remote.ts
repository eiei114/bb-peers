// Talking to linked bb servers.
//
// A "linked server" is any bb server this machine is enrolled in as an
// execution machine (`bb machine create --provider manual` on that server,
// then its installer here). The installer leaves
// ~/.bb-machines/<server-host>/config.json (server URL and the bb connect
// machine header) and auth.json (the machine key). The bb host daemon uses the
// same credential for agents' `bb` commands; this module uses it to read and
// drive that server's threads over its HTTP API. Credentials never leave the
// bb server process: RPC results carry no headers or keys.
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  Indicator,
  LinkedServer,
  RemoteProject,
  RemoteThread,
  TimelineRow,
} from "./contract";

const REQUEST_TIMEOUT_MS = 20_000;
const CACHE_MS = 60_000;

export interface LinkCredential {
  id: string;
  url: string;
  headers: Record<string, string>;
}

type Json = Record<string, unknown>;

export function machinesDir(override?: string): string {
  const fromEnv = process.env.BB_LINKED_SERVERS_DIR?.trim();
  return override?.trim() || fromEnv || join(homedir(), ".bb-machines");
}

async function readJson(path: string): Promise<Json | null> {
  try {
    const value: unknown = JSON.parse(await readFile(path, "utf8"));
    return value !== null && typeof value === "object" ? (value as Json) : null;
  } catch {
    return null;
  }
}

/** Every server this machine has joined, read fresh from disk. */
export async function discoverLinks(dir: string): Promise<LinkCredential[]> {
  let names: string[];
  try {
    names = (await readdir(dir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
  const links: LinkCredential[] = [];
  for (const name of names.sort()) {
    const config = await readJson(join(dir, name, "config.json"));
    const auth = await readJson(join(dir, name, "auth.json"));
    const url = typeof config?.serverUrl === "string" ? config.serverUrl : null;
    const hostKey = typeof auth?.hostKey === "string" ? auth.hostKey : null;
    if (url === null || hostKey === null) continue;
    const extra: Record<string, string> = {};
    const serverHeaders = config?.serverHeaders;
    if (serverHeaders !== null && typeof serverHeaders === "object") {
      for (const [key, value] of Object.entries(serverHeaders as Json)) {
        if (typeof value === "string") extra[key.toLowerCase()] = value;
      }
    }
    links.push({
      id: name,
      url: url.replace(/\/+$/u, ""),
      headers: { authorization: `Bearer ${hostKey}`, ...extra },
    });
  }
  return links;
}

export class RemoteError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
  ) {
    super(message);
    this.name = "RemoteError";
  }
}

export async function remoteRequest(
  link: LinkCredential,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(`${link.url}${path}`, {
      method,
      headers: {
        ...link.headers,
        accept: "application/json",
        "user-agent": "bb-plugin-linked-servers",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new RemoteError(`${hostOf(link.url)} is unreachable: ${reason}`, null);
  }
  const text = await response.text();
  if (!response.ok) {
    let detail = text.trim().slice(0, 300);
    try {
      const parsed = JSON.parse(text) as Json;
      const message = parsed.message ?? parsed.error;
      if (typeof message === "string") detail = message;
    } catch {
      // keep the raw text
    }
    throw new RemoteError(
      `${hostOf(link.url)} answered HTTP ${response.status}${detail === "" ? "" : `: ${detail}`}`,
      response.status,
    );
  }
  if (text.trim() === "") return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new RemoteError(`${hostOf(link.url)} sent a response that is not JSON`, response.status);
  }
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function str(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asArray(value: unknown, key: string): Json[] {
  const list = Array.isArray(value)
    ? value
    : value !== null && typeof value === "object" && Array.isArray((value as Json)[key])
      ? ((value as Json)[key] as unknown[])
      : [];
  return list.filter((item): item is Json => item !== null && typeof item === "object");
}

interface ServerDirectory {
  label: string | null;
  machines: Map<string, string>;
  projects: Map<string, { name: string; machines: string[] }>;
  fetchedAt: number;
}

/** Remote server facts that change rarely, cached per link. */
export class DirectoryCache {
  private readonly entries = new Map<string, ServerDirectory>();

  async get(link: LinkCredential, force = false): Promise<ServerDirectory> {
    const cached = this.entries.get(link.id);
    if (!force && cached !== undefined && Date.now() - cached.fetchedAt < CACHE_MS) {
      return cached;
    }
    const [hosts, projects] = await Promise.all([
      remoteRequest(link, "GET", "/api/v1/hosts"),
      remoteRequest(link, "GET", "/api/v1/projects"),
    ]);
    const machines = new Map<string, string>();
    let label: string | null = null;
    for (const host of asArray(hosts, "hosts")) {
      const id = str(host.id);
      const name = str(host.name);
      if (id === null || name === null) continue;
      machines.set(id, name);
      // The server's own machine has no route; joined machines have one.
      if (label === null && (host.route === null || host.route === undefined)) label = name;
    }
    const projectMap = new Map<string, { name: string; machines: string[] }>();
    for (const project of asArray(projects, "projects")) {
      const id = str(project.id);
      if (id === null) continue;
      const hostIds = asArray(project.sources, "sources")
        .map((source) => str(source.hostId))
        .filter((hostId): hostId is string => hostId !== null);
      projectMap.set(id, {
        name: str(project.name) ?? id,
        machines: [...new Set(hostIds.map((hostId) => machines.get(hostId) ?? hostId))],
      });
    }
    const entry = { label, machines, projects: projectMap, fetchedAt: Date.now() };
    this.entries.set(link.id, entry);
    return entry;
  }

  peek(linkId: string): ServerDirectory | undefined {
    return this.entries.get(linkId);
  }
}

export function serverInfo(
  link: LinkCredential,
  directory: ServerDirectory | undefined,
  error: string | null,
): LinkedServer {
  return {
    id: link.id,
    label: directory?.label ?? hostOf(link.url),
    url: link.url,
    ok: error === null,
    error,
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
  const runtime = thread.runtime as Json | null | undefined;
  const failure = runtime?.failure as Json | string | null | undefined;
  return {
    id: str(thread.id) ?? "",
    title: str(thread.title) ?? str(thread.titleFallback) ?? "Untitled thread",
    status: str(thread.status) ?? "idle",
    indicator: indicatorFor(thread),
    updatedAt: num(thread.updatedAt) ?? num(thread.createdAt) ?? 0,
    projectId,
    projectName: projectId === null ? null : (directory?.projects.get(projectId)?.name ?? null),
    providerId: str(thread.providerId),
    machineName: hostId === null ? null : (directory?.machines.get(hostId) ?? null),
    parentThreadId: str(thread.parentThreadId),
    failure:
      typeof failure === "string"
        ? failure
        : failure !== null && failure !== undefined
          ? (str(failure.message) ?? str(failure.kind))
          : null,
  };
}

export function toProjects(directory: ServerDirectory): RemoteProject[] {
  return [...directory.projects.entries()]
    .map(([id, project]) => ({ id, name: project.name, machines: project.machines }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n…` : text;
}

/** Flatten bb timeline rows into the few shapes the page renders. */
export function toTimelineRows(timeline: unknown): TimelineRow[] {
  const rows = asArray(timeline, "rows");
  const out: TimelineRow[] = [];
  for (const row of rows) {
    const id = str(row.id) ?? `${out.length}`;
    const createdAt = num(row.createdAt) ?? num(row.startedAt);
    const kind = str(row.kind);
    if (kind === "conversation") {
      const role = str(row.role) === "user" ? "user" : "assistant";
      out.push({ id, kind: role, text: str(row.text) ?? "", title: null, status: null, createdAt });
    } else if (kind === "system") {
      const title = str(row.title) ?? str(row.systemKind) ?? "System";
      out.push({
        id,
        kind: "system",
        text: clip(str(row.detail) ?? "", 4000),
        title,
        status: str(row.systemKind) === "error" ? "error" : str(row.status),
        createdAt,
      });
    } else if (kind === "work") {
      const workKind = str(row.workKind) ?? "work";
      let title = workKind;
      let text = "";
      if (workKind === "tool") {
        title = str(row.toolName) ?? "tool";
        const args = row.toolArgs;
        const argText = args === null || args === undefined ? "" : JSON.stringify(args, null, 2);
        text = [argText, str(row.output) ?? ""].filter((part) => part !== "").join("\n\n");
      } else if (workKind === "question") {
        title = "Question";
        text = asArray(row.questions, "questions")
          .map((question) => str(question.prompt) ?? "")
          .join("\n\n");
      } else {
        text = str(row.text) ?? str(row.output) ?? str(row.detail) ?? "";
      }
      out.push({ id, kind: "work", text: clip(text, 6000), title, status: str(row.status), createdAt });
    } else if (kind === "turn") {
      const count = num(row.summaryCount) ?? 0;
      out.push({
        id,
        kind: "turn",
        text: "",
        title: count > 0 ? `Worked · ${count} steps` : "Worked",
        status: str(row.status),
        createdAt: num(row.completedAt) ?? createdAt,
      });
    }
  }
  return out;
}

export function unwrapThread(body: unknown): Json {
  if (body !== null && typeof body === "object") {
    const inner = (body as Json).thread;
    if (inner !== null && typeof inner === "object") return inner as Json;
    return body as Json;
  }
  throw new RemoteError("The server returned no thread", null);
}

export function spawnedThreadId(body: unknown): string {
  if (body !== null && typeof body === "object") {
    const value = body as Json;
    const thread = value.thread as Json | undefined;
    const id = str(thread?.id) ?? str(value.threadId) ?? str(value.id);
    if (id !== null) return id;
  }
  throw new RemoteError("The server did not say which thread it created", null);
}

export function textInput(text: string) {
  return [{ type: "text", text, mentions: [] }];
}
