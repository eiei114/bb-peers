// Talking to peer bb servers.
//
// A peer is any bb server this machine is enrolled in as an execution machine
// (`bb machine create --provider manual` on that server, then its installer
// here). The installer leaves ~/.bb-machines/<server-host>/config.json (server
// URL and the bb connect machine header) and auth.json (the machine key). The
// bb host daemon uses the same credential for agents' `bb` commands; this
// module uses it to read and drive that server's threads over its HTTP API.
// Credentials never leave the bb server process: RPC results carry no headers
// or keys.
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  ExecutionOptions,
  Indicator,
  Interaction,
  OlderCursor,
  PeerServer,
  RemoteProject,
  RemoteThread,
  TimelineRow,
} from "./contract";

const REQUEST_TIMEOUT_MS = 20_000;
const UPLOAD_TIMEOUT_MS = 120_000;
const CACHE_MS = 60_000;
const USER_AGENT = "bb-plugin-peers";

export interface PeerCredential {
  id: string;
  url: string;
  headers: Record<string, string>;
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
    peers.push({
      id: name,
      url: url.replace(/\/+$/u, ""),
      headers: { authorization: `Bearer ${hostKey}`, ...extra },
    });
  }
  return peers;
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

export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export async function remoteRequest(
  peer: PeerCredential,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<unknown> {
  const isForm = body instanceof FormData;
  let response: Response;
  try {
    response = await fetch(`${peer.url}${path}`, {
      method,
      headers: {
        ...peer.headers,
        accept: "application/json",
        "user-agent": USER_AGENT,
        ...(body === undefined || isForm ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(isForm ? UPLOAD_TIMEOUT_MS : REQUEST_TIMEOUT_MS),
    });
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new RemoteError(`${hostOf(peer.url)} is unreachable: ${reason}`, null);
  }
  if (response.status === 204) return null;
  const text = await response.text();
  if (!response.ok) {
    let detail = text.trim().slice(0, 300);
    try {
      const parsed: unknown = JSON.parse(text);
      if (isObject(parsed)) {
        const message = parsed.message ?? parsed.error;
        if (typeof message === "string") detail = message;
      }
    } catch {
      // keep the raw text
    }
    if (response.status === 503 && /offline/iu.test(detail)) {
      throw new RemoteError(`${hostOf(peer.url)} is offline (the computer may be asleep)`, 503);
    }
    throw new RemoteError(
      `${hostOf(peer.url)} answered HTTP ${response.status}${detail === "" ? "" : `: ${detail}`}`,
      response.status,
    );
  }
  if (text.trim() === "") return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new RemoteError(`${hostOf(peer.url)} sent a response that is not JSON`, response.status);
  }
}

export function webSocketUrl(peer: PeerCredential): string {
  return `${peer.url.replace(/^http/u, "ws")}/ws`;
}

export function webSocketHeaders(peer: PeerCredential): Record<string, string> {
  return { ...peer.headers, "user-agent": USER_AGENT };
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

interface ServerDirectory {
  label: string | null;
  machines: Map<string, string>;
  projects: Map<string, { name: string; sources: RemoteProject["sources"] }>;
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
    for (const host of asArray(hosts, "hosts")) {
      const id = str(host.id);
      const name = str(host.name);
      if (id === null || name === null) continue;
      machines.set(id, name);
      // The server's own machine has no route; joined machines have one.
      if (label === null && (host.route === null || host.route === undefined)) label = name;
    }
    const projectMap = new Map<string, { name: string; sources: RemoteProject["sources"] }>();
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
        .filter((source): source is RemoteProject["sources"][number] => source !== null);
      projectMap.set(id, { name: str(project.name) ?? id, sources });
    }
    const entry = { label, machines, projects: projectMap, fetchedAt: Date.now() };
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
  };
}

export function toProjects(directory: ServerDirectory): RemoteProject[] {
  return [...directory.projects.entries()]
    .map(([id, project]) => ({ id, name: project.name, sources: project.sources }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n…` : text;
}

function baseRow(row: Json, index: number): Omit<TimelineRow, "kind"> {
  return {
    id: str(row.id) ?? `row-${index}`,
    text: "",
    title: null,
    status: str(row.status),
    createdAt: num(row.createdAt) ?? num(row.startedAt),
    workKind: null,
    command: null,
    exitCode: null,
    diff: null,
    turn: null,
    attachments: [],
  };
}

function jsonText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

/** Names of a message's attachments: bb's summary object, or a plain list. */
function attachmentNames(value: unknown): string[] {
  if (isObject(value)) {
    const names: string[] = [];
    for (const detail of asArray(value.localFileDetails)) {
      const name = str(detail.name) ?? str(detail.path);
      if (name !== null) names.push(name);
    }
    const imagePaths = Array.isArray(value.localImagePaths) ? value.localImagePaths : [];
    for (const path of imagePaths) if (typeof path === "string") names.push(path);
    const imageUrls = Array.isArray(value.imageUrls) ? value.imageUrls : [];
    for (const url of imageUrls) if (typeof url === "string") names.push(url);
    if (names.length === 0) {
      const files = num(value.localFiles) ?? 0;
      const images = (num(value.localImages) ?? 0) + (num(value.webImages) ?? 0);
      for (let index = 0; index < images; index += 1) names.push("image");
      for (let index = 0; index < files; index += 1) names.push("file");
    }
    return names;
  }
  return asArray(value)
    .map((attachment) => str(attachment.name) ?? str(attachment.path) ?? str(attachment.url))
    .filter((name): name is string => name !== null);
}

function workRow(row: Json, index: number): TimelineRow {
  const workKind = str(row.workKind) ?? "work";
  const out: TimelineRow = { ...baseRow(row, index), kind: "work", workKind, title: workKind };
  const approval = str(row.approvalStatus);
  if (approval === "waiting_for_approval") out.status = "waiting for approval";
  else if (approval === "denied") out.status = "denied";
  switch (workKind) {
    case "command": {
      out.command = str(row.command);
      out.title = str(row.description) ?? "Command";
      out.text = clip(str(row.output) ?? str(row.outputPreview) ?? "", 20_000);
      out.exitCode = num(row.exitCode);
      break;
    }
    case "file-change": {
      const change = isObject(row.change) ? row.change : {};
      const path = str(change.path) ?? "file";
      const stats = isObject(change.diffStats) ? change.diffStats : {};
      out.title = `${str(change.kind) ?? "edit"} ${path}`;
      out.diff = {
        path,
        patch: clip(str(change.diff) ?? "", 200_000),
        added: num(stats.added) ?? 0,
        removed: num(stats.removed) ?? 0,
      };
      out.text = [str(row.stdout), str(row.stderr)].filter(Boolean).join("\n");
      break;
    }
    case "tool": {
      out.title = str(row.toolName) ?? "Tool";
      out.text = clip([jsonText(row.toolArgs), jsonText(row.output)].filter((part) => part !== "").join("\n\n"), 20_000);
      break;
    }
    case "question": {
      out.title = "Question";
      out.status = str(row.lifecycle) ?? out.status;
      const answers = isObject(row.answers) ? row.answers : {};
      out.text = asArray(row.questions)
        .map((question) => {
          const id = str(question.id) ?? "";
          const answer = isObject(answers[id]) ? (answers[id] as Json) : null;
          const chosen = answer === null ? "" : [...(Array.isArray(answer.selected) ? answer.selected : []), answer.freeText].filter(Boolean).join(", ");
          return `${str(question.prompt) ?? ""}${chosen === "" ? "" : `\n→ ${chosen}`}`;
        })
        .join("\n\n");
      break;
    }
    case "approval": {
      const target = isObject(row.target) ? row.target : {};
      out.title = `Approval: ${str(target.toolName) ?? str(row.approvalKind) ?? "request"}`;
      out.status = str(row.lifecycle) ?? out.status;
      break;
    }
    case "file-read":
    case "search":
    case "web-search":
    case "web-fetch": {
      out.title = str(row.path) ?? str(row.query) ?? str(row.url) ?? workKind;
      out.text = clip(jsonText(row.output ?? row.results ?? row.content ?? ""), 8_000);
      break;
    }
    default: {
      out.title = str(row.title) ?? str(row.toolName) ?? workKind;
      out.text = clip(str(row.text) ?? str(row.output) ?? str(row.detail) ?? "", 8_000);
    }
  }
  return out;
}

/** Flatten bb timeline rows into the shapes the page renders. */
export function toTimelineRows(rows: Json[]): TimelineRow[] {
  const out: TimelineRow[] = [];
  rows.forEach((row, index) => {
    const kind = str(row.kind);
    if (kind === "conversation") {
      out.push({
        ...baseRow(row, index),
        kind: str(row.role) === "user" ? "user" : "assistant",
        text: str(row.text) ?? "",
        status: null,
        attachments: attachmentNames(row.attachments),
      });
    } else if (kind === "system") {
      out.push({
        ...baseRow(row, index),
        kind: "system",
        title: str(row.title) ?? str(row.systemKind) ?? "System",
        text: clip(str(row.detail) ?? "", 4000),
        status: str(row.systemKind) === "error" ? "error" : str(row.status),
      });
    } else if (kind === "work") {
      out.push(workRow(row, index));
    } else if (kind === "turn") {
      const children = Array.isArray(row.children) ? asArray(row.children) : null;
      const count = num(row.summaryCount) ?? children?.length ?? 0;
      const turnId = str(row.turnId);
      const seqStart = num(row.sourceSeqStart);
      const seqEnd = num(row.sourceSeqEnd);
      out.push({
        ...baseRow(row, index),
        kind: "turn",
        title: count > 0 ? `Worked · ${count} steps` : "Worked",
        createdAt: num(row.completedAt) ?? num(row.createdAt),
        turn:
          turnId === null || seqStart === null || seqEnd === null
            ? null
            : { turnId, sourceSeqStart: seqStart, sourceSeqEnd: seqEnd, summaryCount: count },
      });
      // Expanded turns carry their rows inline.
      if (children !== null && children.length > 0) out.push(...toTimelineRows(children));
    }
  });
  return out;
}

export function olderCursorOf(timeline: unknown): OlderCursor | null {
  if (!isObject(timeline) || !isObject(timeline.timelinePage)) return null;
  const cursor = timeline.timelinePage.olderCursor;
  if (!isObject(cursor)) return null;
  const anchorSeq = num(cursor.anchorSeq);
  const anchorId = str(cursor.anchorId);
  return anchorSeq === null || anchorId === null ? null : { anchorSeq, anchorId };
}

function subjectSummary(subject: Json): { title: string; detail: string } {
  switch (str(subject.kind)) {
    case "command":
      return {
        title: "Run a command",
        detail: [jsonText(subject.command), str(subject.cwd) === null ? "" : `in ${str(subject.cwd)}`]
          .filter((part) => part !== "")
          .join("\n"),
      };
    case "file_change":
      return { title: "Change files", detail: jsonText(subject.writeScope) };
    case "permission_grant":
      return {
        title: `Grant permissions to ${str(subject.toolName) ?? "a tool"}`,
        detail: jsonText(subject.permissions),
      };
    case "plan":
      return { title: "Approve the plan", detail: jsonText(subject.plan) };
    case "tool_use":
      return {
        title: `Use ${str(subject.tool) ?? "a tool"}`,
        detail: jsonText(isObject(subject.presentation) ? (subject.presentation.input ?? subject.presentation) : subject.presentation),
      };
    default:
      return { title: "Approve a request", detail: jsonText(subject) };
  }
}

export function toInteractions(list: unknown): Interaction[] {
  const out: Interaction[] = [];
  for (const item of asArray(list, "interactions")) {
    if (str(item.status) !== "pending") continue;
    const id = str(item.id);
    const payload = isObject(item.payload) ? item.payload : null;
    if (id === null || payload === null) continue;
    const kind = str(payload.kind);
    if (kind === "approval") {
      const subject = isObject(payload.subject) ? payload.subject : {};
      const { title, detail } = subjectSummary(subject);
      const decisions = (Array.isArray(payload.availableDecisions) ? payload.availableDecisions : []).filter(
        (decision): decision is "allow_once" | "allow_for_session" | "deny" =>
          decision === "allow_once" || decision === "allow_for_session" || decision === "deny",
      );
      out.push({
        id,
        kind: "approval",
        title,
        detail: clip(detail, 8000),
        reason: str(payload.reason),
        decisions: decisions.length > 0 ? decisions : ["allow_once", "deny"],
        questions: [],
        grantedPermissions: str(subject.kind) === "permission_grant" ? (subject.permissions ?? null) : null,
      });
    } else if (kind === "user_question") {
      out.push({
        id,
        kind: "user_question",
        title: "Question",
        detail: "",
        reason: null,
        decisions: [],
        questions: asArray(payload.questions).map((question, index) => ({
          id: str(question.id) ?? `q${index}`,
          prompt: str(question.prompt) ?? "",
          multiSelect: question.multiSelect === true,
          allowFreeText: question.allowFreeText === true,
          required: question.required !== false,
          options: asArray(question.options).map((option) => ({
            value: str(option.value) ?? str(option.label) ?? "",
            label: str(option.label) ?? str(option.value) ?? "",
            description: str(option.description),
          })),
        })),
        grantedPermissions: null,
      });
    } else {
      out.push({
        id,
        kind: "other",
        title: str(payload.title) ?? kind ?? "Request",
        detail: "",
        reason: null,
        decisions: [],
        questions: [],
        grantedPermissions: null,
      });
    }
  }
  return out;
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

export function textInput(text: string): Json[] {
  return text.trim() === "" ? [] : [{ type: "text", text, mentions: [] }];
}
