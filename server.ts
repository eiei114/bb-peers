// Peers — see and drive the threads of other bb servers this machine is
// enrolled in, from this bb's UI and CLI.
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { extractVideoFrames, isVideo } from "./lib/video-frames";
import { PEERS_CHANGED, rpcContract } from "./contract";
import type {
  AttachmentUpload,
  PeerServer,
  PeersChange,
  RemoteThread,
  Resolution,
  ThreadTarget,
  TimelineRow,
} from "./contract";
import {
  DirectoryCache,
  RemoteError,
  asArray,
  discoverPeers,
  hostOf,
  machinesDir,
  olderCursorOf,
  remoteRequest,
  serverInfo,
  spawnedThreadId,
  textInput,
  toExecutionOptions,
  toInteractions,
  toProjects,
  toRemoteThread,
  toTimelineRows,
  unwrapThread,
  uploadAttachment,
  webSocketHeaders,
  webSocketUrl,
  type PeerCredential,
} from "./remote";
import {
  AUTO_MODEL_ID,
  PEERS_PROVIDER_ID,
  PERSONAL_PROJECT_ID,
  attachMessage,
  decodeProviderThreadId,
  decodeTarget,
  encodeTarget,
  matchProject,
} from "./bridge/target";

export { rpcContract };

const THREAD_PAGE = 80;
const TIMELINE_SEGMENTS = 30;
const WATCH_LEASE_MS = 3 * 60_000;
const PING_MS = 25_000;
const REDISCOVER_MS = 60_000;
const PUBLISH_DEBOUNCE_MS = 350;
const RECONNECT_MIN_MS = 3_000;
const RECONNECT_MAX_MS = 120_000;
// When a peer's change stream cannot open (bb connect admits machine
// credentials on /api only, not on /ws), the watcher polls cheap endpoints
// instead, but only while someone is looking at that peer.
const POLL_TICK_MS = 1_000;
const INTEREST_MS = 2 * 60_000;
const POLL_THREAD_MS = 2_000;
const POLL_LIST_WATCHING_MS = 4_000;
const POLL_LIST_MS = 8_000;
const POLL_ERROR_BACKOFF_MS = 15_000;
const POLL_MAX_THREADS = 5;

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

interface ExecutionChoice {
  providerId?: string;
  model?: string;
  reasoningLevel?: string;
  permissionMode?: string;
}

function executionFields(choice: ExecutionChoice): Record<string, string> {
  const out: Record<string, string> = {};
  if (choice.providerId) out.providerId = choice.providerId;
  if (choice.model) out.model = choice.model;
  if (choice.reasoningLevel) out.reasoningLevel = choice.reasoningLevel;
  if (choice.permissionMode) out.permissionMode = choice.permissionMode;
  return out;
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    machinesDir: {
      type: "string",
      label: "Joined servers folder",
      description:
        "Where this machine's bb host daemon keeps the servers it joined. Leave empty for ~/.bb-machines.",
      default: "",
    },
  });
  const { machinesDir: dirSetting } = await settings.get();
  const dir = machinesDir(typeof dirSetting === "string" ? dirSetting : "");
  const directory = new DirectoryCache();

  // ---- The Peers provider ----------------------------------------------------
  // Threads on the "Peers" provider are ordinary threads here whose agent runs
  // on a peer server (bridge/peers-bridge.ts). The bridge matches the local
  // project to the peer's by git remote or name, so it needs both here.
  const localProjects = new Map<string, { name: string; gitRemoteUrl: string | null }>();
  let projectsLoading: Promise<void> | null = null;
  function refreshLocalProjects(): Promise<void> {
    projectsLoading ??= (async () => {
      try {
        const list = (await bb.sdk.projects.list()) as unknown as { id: string; name: string; gitRemoteUrl?: string | null }[];
        for (const project of list) {
          localProjects.set(project.id, { name: project.name, gitRemoteUrl: project.gitRemoteUrl ?? null });
        }
      } catch (cause) {
        bb.log.warn(`Peers could not list this server's projects: ${errorText(cause)}`);
      } finally {
        projectsLoading = null;
      }
    })();
    return projectsLoading;
  }
  void refreshLocalProjects();

  bb.providers.register({
    id: PEERS_PROVIDER_ID,
    displayName: "Peers",
    icon: "peers/peers",
    maintenance: { health: true, usage: false, installation: false },
    capabilities: {
      supportsServiceTier: false,
      supportsNativeUserQuestion: true,
      fork: "none",
      supportsManualCompaction: false,
      supportsThreadArchive: false,
      supportsThreadRename: false,
      permissionModes: ["accept-edits", "auto", "full"],
      reasoningLevels: ["none", "low", "medium", "high", "xhigh", "max"],
    },
    composerActions: [],
    models: {
      fallback: [
        {
          id: AUTO_MODEL_ID,
          displayName: "Peer default",
          description: "The first joined server's default agent and model.",
          supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Medium" }],
          defaultReasoningEffort: "medium",
          isDefault: true,
        },
      ],
      scope: "host",
    },
    deriveProviderOptions(context) {
      if (context.projectId === PERSONAL_PROJECT_ID) {
        const dirValue = context.settings.machinesDir;
        return {
          projectPersonal: true,
          ...(typeof dirValue === "string" && dirValue.trim() !== "" ? { machinesDir: dirValue.trim() } : {}),
        };
      }
      const project = localProjects.get(context.projectId);
      if (project === undefined) void refreshLocalProjects();
      const dirValue = context.settings.machinesDir;
      return {
        ...(project === undefined ? {} : { projectName: project.name }),
        ...(project?.gitRemoteUrl ? { projectGitRemote: project.gitRemoteUrl } : {}),
        ...(typeof dirValue === "string" && dirValue.trim() !== "" ? { machinesDir: dirValue.trim() } : {}),
      };
    },
  });
  const watcher = new PeerWatcher((change) => bb.realtime.publish(PEERS_CHANGED, change));

  async function peers(): Promise<PeerCredential[]> {
    return discoverPeers(dir);
  }

  async function findPeer(ref: string): Promise<PeerCredential> {
    const all = await peers();
    if (all.length === 0) {
      throw new Error(
        `This machine has not joined any other bb server (nothing in ${dir}). On the other server run \`bb machine create --provider manual\` and run the printed command here.`,
      );
    }
    const wanted = ref.trim().toLowerCase();
    const byId = all.find((peer) => peer.id.toLowerCase() === wanted);
    if (byId !== undefined) return byId;
    // Matching by machine name needs each server's name; fetch the ones not
    // known yet (an unreachable server just keeps matching by id).
    await Promise.all(
      all
        .filter((peer) => directory.peek(peer.id) === undefined)
        .map((peer) => directory.get(peer).catch(() => undefined)),
    );
    const exact = all.find((peer) => (directory.peek(peer.id)?.label ?? "").toLowerCase() === wanted);
    if (exact !== undefined) return exact;
    const partial = all.filter(
      (peer) =>
        peer.id.toLowerCase().includes(wanted) ||
        (directory.peek(peer.id)?.label ?? "").toLowerCase().includes(wanted),
    );
    if (partial.length === 1 && partial[0] !== undefined) return partial[0];
    const names = all.map((peer) => peer.id).join(", ");
    throw new Error(
      partial.length > 1
        ? `"${ref}" matches several peer servers: ${names}`
        : `No peer server matches "${ref}". Peers: ${names}`,
    );
  }

  async function directoryOf(peer: PeerCredential) {
    return directory.get(peer).catch(() => directory.peek(peer.id));
  }

  function info(peer: PeerCredential, error: string | null): PeerServer {
    return serverInfo(peer, directory.peek(peer.id), error, watcher.isLive(peer.id));
  }

  async function listServers(): Promise<PeerServer[]> {
    const all = await peers();
    return Promise.all(
      all.map(async (peer) => {
        try {
          await directory.get(peer);
          return info(peer, null);
        } catch (cause) {
          return info(peer, errorText(cause));
        }
      }),
    );
  }

  async function listThreads(peer: PeerCredential, archived = false): Promise<RemoteThread[]> {
    watcher.touch(peer.id);
    const dirInfo = await directoryOf(peer);
    const query = new URLSearchParams({
      limit: String(THREAD_PAGE),
      archived: archived ? "true" : "false",
      hasParent: "false",
    });
    const body = await remoteRequest(peer, "GET", `/api/v1/threads?${query}`);
    return asArray(body, "threads")
      .filter((item) => item.visibility === undefined || item.visibility === "visible")
      .map((item) => toRemoteThread(item, dirInfo))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  function threadPath(threadId: string, rest = ""): string {
    return `/api/v1/threads/${encodeURIComponent(threadId)}${rest}`;
  }

  /**
   * One thread as the list shows it: the list rows carry the machine and
   * pending-request fields that GET /threads/:id leaves out.
   */
  async function fetchThread(peer: PeerCredential, threadId: string) {
    const query = new URLSearchParams({ threadIds: threadId, includeHidden: "true", limit: "1" });
    const listed = asArray(await remoteRequest(peer, "GET", `/api/v1/threads?${query}`), "threads").find(
      (item) => item.id === threadId,
    );
    return listed ?? unwrapThread(await remoteRequest(peer, "GET", threadPath(threadId)));
  }

  async function viewThread(peer: PeerCredential, threadId: string) {
    watcher.watch(peer.id, threadId);
    const dirInfo = await directoryOf(peer);
    const query = new URLSearchParams({ segmentLimit: String(TIMELINE_SEGMENTS) });
    const [threadBody, timeline, interactionsBody] = await Promise.all([
      fetchThread(peer, threadId),
      remoteRequest(peer, "GET", threadPath(threadId, `/timeline?${query}`)),
      remoteRequest(peer, "GET", threadPath(threadId, "/interactions")).catch(() => []),
    ]);
    const interactions = toInteractions(interactionsBody);
    const thread = toRemoteThread(
      interactions.length > 0 ? { ...threadBody, hasPendingInteraction: true } : threadBody,
      dirInfo,
    );
    return {
      server: info(peer, null),
      thread,
      rows: toTimelineRows(asArray(timeline, "rows")),
      olderCursor: olderCursorOf(timeline),
      interactions,
      webUrl: `${peer.url}/threads/${encodeURIComponent(threadId)}`,
    };
  }

  async function olderRows(
    peer: PeerCredential,
    threadId: string,
    cursor: { anchorSeq: number; anchorId: string },
  ) {
    const query = new URLSearchParams({
      segmentLimit: String(TIMELINE_SEGMENTS),
      beforeAnchorSeq: String(cursor.anchorSeq),
      beforeAnchorId: cursor.anchorId,
    });
    const timeline = await remoteRequest(peer, "GET", threadPath(threadId, `/timeline?${query}`));
    return { rows: toTimelineRows(asArray(timeline, "rows")), olderCursor: olderCursorOf(timeline) };
  }

  async function turnDetails(
    peer: PeerCredential,
    threadId: string,
    turn: { turnId: string; sourceSeqStart: number; sourceSeqEnd: number },
  ): Promise<TimelineRow[]> {
    // Pages come newest first; walk back a bounded number of them.
    const pages: TimelineRow[][] = [];
    let before: string | null = null;
    for (let page = 0; page < 8; page += 1) {
      const query = new URLSearchParams({
        turnId: turn.turnId,
        sourceSeqStart: String(turn.sourceSeqStart),
        sourceSeqEnd: String(turn.sourceSeqEnd),
      });
      if (before !== null) query.set("beforeCursor", before);
      const body = await remoteRequest(
        peer,
        "GET",
        threadPath(threadId, `/timeline/turn-summary-details?${query}`),
      );
      pages.unshift(toTimelineRows(asArray(body, "rows")));
      const next =
        body !== null && typeof body === "object" ? (body as { olderCursor?: unknown }).olderCursor : null;
      if (typeof next !== "string" || next === "") break;
      before = next;
    }
    return pages.flat();
  }

  async function projectIdOf(peer: PeerCredential, threadId: string): Promise<string> {
    const thread = unwrapThread(await remoteRequest(peer, "GET", threadPath(threadId)));
    const projectId = typeof thread.projectId === "string" ? thread.projectId : null;
    if (projectId === null) throw new Error("This thread has no project to upload attachments to");
    return projectId;
  }

  /** Still frames of a video, uploaded beside it, and a line saying what they are. */
  async function videoStills(peer: PeerCredential, projectId: string, file: AttachmentUpload) {
    const dir = await mkdtemp(join(tmpdir(), "peers-video-"));
    try {
      const path = join(dir, basename(file.name) || "video");
      await writeFile(path, Buffer.from(file.dataBase64, "base64"));
      const stills = await extractVideoFrames(path, file.name, dir);
      if (stills === null) return [];
      const items = [];
      for (const frame of stills.frames) items.push(await uploadAttachment(peer, projectId, frame));
      return [...items, ...textInput(stills.note)];
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async function buildInput(
    peer: PeerCredential,
    projectId: string | (() => Promise<string>),
    text: string,
    attachments: AttachmentUpload[] | undefined,
  ) {
    const input = textInput(text);
    if (attachments !== undefined && attachments.length > 0) {
      const project = typeof projectId === "string" ? projectId : await projectId();
      for (const file of attachments) {
        input.push(await uploadAttachment(peer, project, file));
        if (isVideo(file.name, file.mimeType)) input.push(...(await videoStills(peer, project, file)));
      }
    }
    if (input.length === 0) throw new Error("Nothing to send");
    return input;
  }

  async function send(
    peer: PeerCredential,
    threadId: string,
    text: string,
    attachments?: AttachmentUpload[],
    choice: ExecutionChoice = {},
  ): Promise<string> {
    const input = await buildInput(peer, () => projectIdOf(peer, threadId), text, attachments);
    // "auto" starts a turn when the thread is idle and queues behind a running
    // one, like sending from bb's own composer.
    const body = await remoteRequest(peer, "POST", threadPath(threadId, "/send"), {
      input,
      mode: "auto",
      ...executionFields(choice),
    });
    const delivery =
      body !== null && typeof body === "object" ? (body as { delivery?: unknown }).delivery : undefined;
    return typeof delivery === "string" ? delivery : "sent";
  }

  async function stop(peer: PeerCredential, threadId: string) {
    await remoteRequest(peer, "POST", threadPath(threadId, "/stop"));
  }

  async function markRead(peer: PeerCredential, threadId: string) {
    await remoteRequest(peer, "POST", threadPath(threadId, "/read"));
  }

  async function resolveInteraction(
    peer: PeerCredential,
    threadId: string,
    interactionId: string,
    resolution: Resolution,
  ) {
    // bb requires grantedPermissions on allow decisions, null when the
    // request grants nothing.
    const body =
      "decision" in resolution && resolution.decision !== "deny"
        ? { decision: resolution.decision, grantedPermissions: resolution.grantedPermissions ?? null }
        : resolution;
    await remoteRequest(
      peer,
      "POST",
      threadPath(threadId, `/interactions/${encodeURIComponent(interactionId)}/resolve`),
      body,
    );
  }

  async function executionOptions(
    peer: PeerCredential,
    args: { projectId?: string; hostId?: string; providerId?: string },
  ) {
    const query = new URLSearchParams();
    if (args.projectId) query.set("projectId", args.projectId);
    if (args.hostId) query.set("hostId", args.hostId);
    if (args.providerId) query.set("providerId", args.providerId);
    return toExecutionOptions(await remoteRequest(peer, "GET", `/api/v1/system/execution-options?${query}`));
  }

  interface SpawnArgs extends ExecutionChoice {
    projectId: string;
    prompt: string;
    title?: string;
    hostId?: string;
    workspace?: "project-default" | "checkout" | "worktree";
    attachments?: AttachmentUpload[];
  }

  function environmentFor(args: SpawnArgs) {
    const workspace = args.workspace ?? "project-default";
    if (args.hostId === undefined || args.hostId === "") {
      if (workspace === "project-default") return { type: "project-default" };
      throw new Error("Pick a machine to choose how the workspace is set up");
    }
    return {
      type: "host",
      hostId: args.hostId,
      workspace:
        workspace === "worktree"
          ? { type: "managed-worktree", baseBranch: { kind: "default" } }
          : { type: "unmanaged", path: null },
    };
  }

  async function spawn(peer: PeerCredential, args: SpawnArgs): Promise<string> {
    const input = await buildInput(peer, args.projectId, args.prompt, args.attachments);
    const body = await remoteRequest(peer, "POST", "/api/v1/threads", {
      projectId: args.projectId,
      environment: environmentFor(args),
      input,
      origin: "sdk",
      originKind: null,
      startedOnBehalfOf: null,
      ...(args.title === undefined || args.title === "" ? {} : { title: args.title }),
      ...executionFields(args),
    });
    const threadId = spawnedThreadId(body);
    watcher.watch(peer.id, threadId);
    return threadId;
  }

  async function output(peer: PeerCredential, threadId: string): Promise<string> {
    const body = await remoteRequest(peer, "GET", threadPath(threadId, "/output"));
    if (body !== null && typeof body === "object") {
      const value = (body as { output?: unknown }).output;
      if (typeof value === "string") return value;
    }
    return "";
  }

  async function waitIdle(peer: PeerCredential, threadId: string, timeoutMs: number): Promise<RemoteThread> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const thread = toRemoteThread(await fetchThread(peer, threadId), directory.peek(peer.id));
      const working = thread.indicator === "runtime" || thread.indicator === "queued-waiting";
      if (!working) return thread;
      if (Date.now() >= deadline) {
        throw new Error(`Thread ${threadId} is still ${thread.status} after ${Math.round(timeoutMs / 1000)}s`);
      }
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  }

  bb.rpc.register(rpcContract, {
    servers_list: async () => ({ servers: await listServers() }),
    threads_list: async ({ serverId, archived }) => ({
      threads: await listThreads(await findPeer(serverId), archived ?? false),
    }),
    thread_view: async ({ serverId, threadId }) => viewThread(await findPeer(serverId), threadId),
    thread_older: async ({ serverId, threadId, cursor }) => olderRows(await findPeer(serverId), threadId, cursor),
    turn_details: async ({ serverId, threadId, turnId, sourceSeqStart, sourceSeqEnd }) => ({
      rows: await turnDetails(await findPeer(serverId), threadId, { turnId, sourceSeqStart, sourceSeqEnd }),
    }),
    thread_send: async ({ serverId, threadId, text, attachments, ...choice }) => ({
      delivery: await send(await findPeer(serverId), threadId, text, attachments, choice),
    }),
    thread_stop: async ({ serverId, threadId }) => {
      await stop(await findPeer(serverId), threadId);
      return { ok: true };
    },
    thread_mark_read: async ({ serverId, threadId }) => {
      await markRead(await findPeer(serverId), threadId);
      return { ok: true };
    },
    interaction_resolve: async ({ serverId, threadId, interactionId, resolution }) => {
      await resolveInteraction(await findPeer(serverId), threadId, interactionId, resolution);
      return { ok: true };
    },
    thread_mirror: async ({ serverId, threadId }) => mirrorThread(await findPeer(serverId), threadId),
    thread_targets: async ({ threadIds }) => {
      const targets: Record<string, ThreadTarget | null> = {};
      await Promise.all(
        threadIds.map(async (threadId) => {
          try {
            targets[threadId] = await targetOf(threadId);
          } catch {
            targets[threadId] = null;
          }
        }),
      );
      return { targets };
    },
    projects_list: async ({ serverId }) => ({
      projects: toProjects(await directory.get(await findPeer(serverId), true)),
    }),
    execution_options: async ({ serverId, ...args }) => executionOptions(await findPeer(serverId), args),
    thread_spawn: async ({ serverId, ...args }) => ({
      threadId: await spawn(await findPeer(serverId), args),
    }),
  });

  // ---- Where local Peers threads run (sidebar badge, composer segment) -----
  const providerNames = new Map<string, { at: number; names: Map<string, string> }>();
  async function providerNameOf(peer: PeerCredential, providerId: string): Promise<string | null> {
    const cached = providerNames.get(peer.id);
    if (cached !== undefined && Date.now() - cached.at < 10 * 60_000) return cached.names.get(providerId) ?? null;
    try {
      const options = await executionOptions(peer, {});
      const names = new Map(options.providers.map((provider) => [provider.id, provider.displayName]));
      providerNames.set(peer.id, { at: Date.now(), names });
      return names.get(providerId) ?? null;
    } catch {
      return null;
    }
  }

  /**
   * The peer thread a local Peers thread follows: recorded when it was opened
   * from the peer's list, else read from the provider thread id the bridge
   * reported (which names it once the peer has created it).
   */
  async function remoteThreadOf(threadId: string): Promise<{ serverId: string; remoteThreadId: string } | null> {
    const known = await bb.storage.kv.get<{ serverId: string; remoteThreadId: string }>(`mirror-of:${threadId}`);
    if (known !== null && typeof known === "object" && typeof known.remoteThreadId === "string") return known;
    const page = (await bb.sdk.threads.events.list({
      threadId,
      types: ["thread/identity", "turn/started", "thread/started"],
      order: "desc",
      limit: "1",
    })) as unknown;
    const events = asArray(page, "events");
    const data = events[0]?.data;
    const providerThreadId =
      data !== null && typeof data === "object" && typeof (data as { providerThreadId?: unknown }).providerThreadId === "string"
        ? (data as { providerThreadId: string }).providerThreadId
        : null;
    const decoded = providerThreadId === null ? null : decodeProviderThreadId(providerThreadId);
    if (decoded === null || decoded.remoteThreadId === null) return null;
    const found = { serverId: decoded.serverId, remoteThreadId: decoded.remoteThreadId };
    await bb.storage.kv.set(`mirror-of:${threadId}`, found);
    return found;
  }

  async function targetOf(threadId: string): Promise<ThreadTarget | null> {
    const options = (await bb.sdk.threads.defaultExecutionOptions({ threadId })) as { model?: unknown } | null;
    const model = typeof options?.model === "string" ? options.model : null;
    const target = decodeTarget(model);
    const remote = await remoteThreadOf(threadId).catch(() => null);
    const remoteThreadId = remote?.remoteThreadId ?? null;
    const all = await peers();
    const peer =
      target !== null ? all.find((candidate) => candidate.id === target.serverId) : model === AUTO_MODEL_ID ? all[0] : undefined;
    if (peer === undefined) {
      return target === null
        ? null
        : {
            serverId: target.serverId,
            serverLabel: target.serverId,
            providerId: target.providerId,
            providerName: null,
            model: target.model,
            remoteThreadId,
          };
    }
    const label = (await directoryOf(peer))?.label ?? hostOf(peer.url);
    return {
      serverId: peer.id,
      serverLabel: label,
      providerId: target?.providerId ?? null,
      providerName: target === null ? null : await providerNameOf(peer, target.providerId),
      model: target?.model ?? null,
      remoteThreadId,
    };
  }

  // ---- Continuing a peer thread as an ordinary thread here --------------------
  async function localHostId(): Promise<string | null> {
    try {
      const hosts = asArray(await bb.sdk.hosts.list(), "hosts");
      const main = hosts.find((host) => host.route === null || host.route === undefined) ?? hosts[0];
      return typeof main?.id === "string" ? main.id : null;
    } catch {
      return null;
    }
  }

  /** The model the peer thread last ran with, else its agent's default there. */
  async function peerModelOf(peer: PeerCredential, threadId: string, providerId: string, projectId: string) {
    try {
      const timeline = await remoteRequest(peer, "GET", `${threadPath(threadId, "/timeline")}?segmentLimit=1&deferContent=true`);
      let end =
        timeline !== null && typeof timeline === "object" && typeof (timeline as { maxSeq?: unknown }).maxSeq === "number"
          ? (timeline as { maxSeq: number }).maxSeq
          : 0;
      for (let page = 0; page < 5 && end > 0; page += 1) {
        const after = Math.max(0, end - 100);
        const events = asArray(await remoteRequest(peer, "GET", `${threadPath(threadId, "/events")}?afterSeq=${after}&limit=100`));
        for (const event of events.reverse()) {
          if (event.type !== "client/turn/requested") continue;
          const data = event.data as { execution?: { model?: unknown } } | undefined;
          if (typeof data?.execution?.model === "string" && data.execution.model !== "") return data.execution.model;
        }
        end = after;
      }
    } catch {
      // fall back to the agent's default
    }
    try {
      const options = await executionOptions(peer, { projectId, providerId });
      return (options.models.find((model) => model.isDefault) ?? options.models[0])?.id ?? null;
    } catch {
      return null;
    }
  }

  async function mirrorThread(peer: PeerCredential, remoteThreadId: string) {
    const key = `mirror:${peer.id}:${remoteThreadId}`;
    const known = await bb.storage.kv.get<string>(key);
    if (typeof known === "string") {
      try {
        const thread = (await bb.sdk.threads.get({ threadId: known })) as {
          deletedAt?: number | null;
          archivedAt?: number | null;
        };
        if (!thread.deletedAt && !thread.archivedAt) return { threadId: known, created: false };
      } catch {
        // the local thread is gone; open a new one
      }
    }
    const remote = await fetchThread(peer, remoteThreadId);
    const remoteProjectId = typeof remote.projectId === "string" ? remote.projectId : null;
    const providerId = typeof remote.providerId === "string" ? remote.providerId : null;
    if (remoteProjectId === null || providerId === null) throw new Error("That thread has no project or agent to continue with");
    // A personal thread (no repository) goes to the personal project here.
    let local: { id: string } | undefined = { id: PERSONAL_PROJECT_ID };
    if (remoteProjectId !== PERSONAL_PROJECT_ID) {
      const remoteProject = asArray(await remoteRequest(peer, "GET", "/api/v1/projects"), "projects").find(
        (project) => project.id === remoteProjectId,
      );
      const projectName = typeof remoteProject?.name === "string" ? remoteProject.name : remoteProjectId;
      await refreshLocalProjects();
      local = matchProject(
        [...localProjects].map(([id, project]) => ({ id, ...project })),
        {
          name: projectName,
          gitRemoteUrl: typeof remoteProject?.gitRemoteUrl === "string" ? remoteProject.gitRemoteUrl : null,
        },
      );
      if (local === undefined) {
        throw new Error(`No project here matches "${projectName}". Add the same repository as a project on this bb first.`);
      }
    }
    const model = await peerModelOf(peer, remoteThreadId, providerId, remoteProjectId);
    if (model === null) throw new Error("Could not tell which model that thread runs on");
    // The agent, its files and its workspace stay on the peer. bb still gives
    // every thread an environment, so this one gets the project's existing
    // checkout here (no new worktree), which the thread never touches.
    const hostId = await localHostId();
    const title = [remote.title, remote.titleFallback].find((value) => typeof value === "string" && value !== "");
    const created = await bb.sdk.threads.spawn({
      projectId: local.id,
      environment:
        hostId === null
          ? { type: "project-default" }
          : { type: "host", hostId, workspace: { type: "unmanaged", path: null } },
      providerId: PEERS_PROVIDER_ID,
      model: encodeTarget({ serverId: peer.id, providerId, model }),
      ...(typeof title === "string" ? { title } : {}),
      input: [{ type: "text", text: attachMessage(peer.id, remoteThreadId), mentions: [], visibility: "agent-only" }],
    } as unknown as Parameters<typeof bb.sdk.threads.spawn>[0]);
    const threadId = spawnedThreadId(created);
    await bb.storage.kv.set(key, threadId);
    await bb.storage.kv.set(`mirror-of:${threadId}`, { serverId: peer.id, remoteThreadId });
    return { threadId, created: true };
  }

  bb.background.service("peer-watch", {
    start: (signal) => watcher.run(signal, peers),
  });

  // ---- `bb peers` -------------------------------------------------------
  const usage = [
    "Usage:",
    "  bb peers servers [--json]",
    "  bb peers threads <server> [--archived] [--json]",
    "  bb peers projects <server> [--json]",
    "  bb peers show <server> <thread-id> [--json]",
    "  bb peers output <server> <thread-id>",
    "  bb peers tell <server> <thread-id> [--model <id>] [--file <path>]... <message...>",
    "  bb peers spawn <server> --project <project-id> [--title <t>] [--machine <host-id>] [--worktree]",
    "                [--provider <id>] [--model <id>] [--reasoning <level>] [--permission <mode>]",
    "                [--file <path>]... <prompt...>",
    "  bb peers wait <server> <thread-id> [--timeout <seconds>] [--json]",
    "  bb peers requests <server> <thread-id> [--json]",
    "  bb peers approve <server> <thread-id> <request-id> [--session]",
    "  bb peers deny <server> <thread-id> <request-id>",
    "  bb peers answer <server> <thread-id> <request-id> <answer> [<answer>...]   (one per question; comma-separate multi-select)",
    "  bb peers stop <server> <thread-id>",
    "",
    "<server> is a peer server's id, its machine name, or a unique part of either.",
    "--file paths are read on the machine running this bb server.",
  ].join("\n");

  function takeOption(args: string[], name: string): string | undefined {
    const index = args.indexOf(name);
    if (index === -1) return undefined;
    const value = args[index + 1];
    args.splice(index, value === undefined ? 1 : 2);
    return value;
  }

  function takeOptions(args: string[], name: string): string[] {
    const values: string[] = [];
    for (let value = takeOption(args, name); value !== undefined; value = takeOption(args, name)) values.push(value);
    return values;
  }

  const MIME_BY_EXT: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".txt": "text/plain",
    ".md": "text/markdown",
    ".json": "application/json",
    ".pdf": "application/pdf",
    ".log": "text/plain",
  };

  /** Read files named on the command line (paths on the machine running this bb server). */
  async function filesFromPaths(paths: string[]): Promise<AttachmentUpload[] | undefined> {
    if (paths.length === 0) return undefined;
    return Promise.all(
      paths.map(async (path) => {
        const info = await stat(path);
        if (info.size > 25 * 1024 * 1024) throw new Error(`${path} is larger than 25 MB`);
        return {
          name: basename(path),
          mimeType: MIME_BY_EXT[extname(path).toLowerCase()] ?? "application/octet-stream",
          dataBase64: (await readFile(path)).toString("base64"),
        };
      }),
    );
  }

  function takeFlag(args: string[], name: string): boolean {
    const index = args.indexOf(name);
    if (index === -1) return false;
    args.splice(index, 1);
    return true;
  }

  function formatThread(thread: RemoteThread): string {
    const where = [thread.projectName, thread.machineName].filter(Boolean).join(" · ");
    const waiting = thread.hasPendingInteraction ? "  [needs input]" : "";
    return `${thread.id}  ${thread.status.padEnd(7)}  ${thread.title}${where === "" ? "" : `  (${where})`}${waiting}`;
  }

  bb.cli.register({
    name: "peers",
    summary: "See and drive threads on other bb servers this machine has joined",
    commands: [
      { name: "servers", summary: "List peer servers", usage: "bb peers servers [--json]" },
      { name: "threads", summary: "List a peer server's threads", usage: "bb peers threads <server> [--archived] [--json]" },
      { name: "projects", summary: "List a peer server's projects and machines", usage: "bb peers projects <server> [--json]" },
      { name: "show", summary: "Show a remote thread's conversation", usage: "bb peers show <server> <thread-id> [--json]" },
      { name: "output", summary: "Print a remote thread's final output", usage: "bb peers output <server> <thread-id>" },
      { name: "tell", summary: "Send a follow-up to a remote thread", usage: "bb peers tell <server> <thread-id> <message...>" },
      { name: "spawn", summary: "Start a thread on a peer server", usage: "bb peers spawn <server> --project <project-id> <prompt...>" },
      { name: "wait", summary: "Wait until a remote thread stops working", usage: "bb peers wait <server> <thread-id> [--timeout <seconds>]" },
      { name: "requests", summary: "List a remote thread's pending approvals and questions", usage: "bb peers requests <server> <thread-id>" },
      { name: "approve", summary: "Approve a remote thread's pending request", usage: "bb peers approve <server> <thread-id> <request-id> [--session]" },
      { name: "deny", summary: "Deny a remote thread's pending request", usage: "bb peers deny <server> <thread-id> <request-id>" },
      { name: "answer", summary: "Answer a remote thread's pending question", usage: "bb peers answer <server> <thread-id> <request-id> <answer...>" },
      { name: "stop", summary: "Stop a remote thread", usage: "bb peers stop <server> <thread-id>" },
    ],
    async run(argv) {
      const args = [...argv];
      const json = takeFlag(args, "--json");
      const archived = takeFlag(args, "--archived");
      const [command, ...params] = args;
      const ok = (value: unknown, text: string) => ({
        exitCode: 0,
        stdout: json ? JSON.stringify(value, null, 2) : text,
      });
      const fail = (message: string) => ({ exitCode: 1, stderr: message });
      try {
        switch (command) {
          case undefined:
          case "help":
          case "--help":
          case "-h":
            return { exitCode: 0, stdout: usage };
          case "servers": {
            const servers = await listServers();
            if (servers.length === 0) return ok(servers, `No peer servers in ${dir}.`);
            return ok(
              servers,
              servers
                .map((server) => `${server.id}  ${server.label}  ${server.ok ? "ok" : `error: ${server.error}`}`)
                .join("\n"),
            );
          }
          case "threads": {
            const [ref] = params;
            if (ref === undefined) break;
            const threads = await listThreads(await findPeer(ref), archived);
            return ok(threads, threads.length === 0 ? "No threads." : threads.map(formatThread).join("\n"));
          }
          case "projects": {
            const [ref] = params;
            if (ref === undefined) break;
            const projects = toProjects(await directory.get(await findPeer(ref), true));
            return ok(
              projects,
              projects
                .map((project) => {
                  const machines = project.sources
                    .map((source) => `${source.machineName} (${source.hostId})${source.isDefault ? "*" : ""}`)
                    .join(", ");
                  return `${project.id}  ${project.name}  [${machines}]`;
                })
                .join("\n"),
            );
          }
          case "show": {
            const [ref, threadId] = params;
            if (ref === undefined || threadId === undefined) break;
            const view = await viewThread(await findPeer(ref), threadId);
            const lines = [formatThread(view.thread), view.webUrl, ""];
            for (const row of view.rows) {
              if (row.kind === "user") lines.push(`> ${row.text.replace(/\n/gu, "\n> ")}`, "");
              else if (row.kind === "assistant") lines.push(row.text, "");
              else if (row.title !== null) {
                lines.push(`[${row.kind}] ${row.title}${row.status === null ? "" : ` (${row.status})`}`);
              }
            }
            for (const interaction of view.interactions) {
              lines.push("", `! ${interaction.id}  ${interaction.title}`);
              if (interaction.detail !== "") lines.push(interaction.detail);
              for (const question of interaction.questions) lines.push(`? ${question.prompt}`);
            }
            return ok(view, lines.join("\n").trimEnd());
          }
          case "output": {
            const [ref, threadId] = params;
            if (ref === undefined || threadId === undefined) break;
            return { exitCode: 0, stdout: await output(await findPeer(ref), threadId) };
          }
          case "tell": {
            const options = [...params];
            const model = takeOption(options, "--model");
            const files = await filesFromPaths(takeOptions(options, "--file"));
            const [ref, threadId, ...words] = options;
            const message = words.join(" ").trim();
            if (ref === undefined || threadId === undefined || (message === "" && files === undefined)) break;
            const delivery = await send(await findPeer(ref), threadId, message, files, { model });
            return ok({ delivery }, delivery === "queued" ? `Queued for ${threadId}` : `Sent to ${threadId}`);
          }
          case "spawn": {
            const options = [...params];
            const projectId = takeOption(options, "--project");
            const title = takeOption(options, "--title");
            const hostId = takeOption(options, "--machine");
            const providerId = takeOption(options, "--provider");
            const model = takeOption(options, "--model");
            const reasoningLevel = takeOption(options, "--reasoning");
            const permissionMode = takeOption(options, "--permission");
            const worktree = takeFlag(options, "--worktree");
            const attachments = await filesFromPaths(takeOptions(options, "--file"));
            const [ref, ...words] = options;
            const prompt = words.join(" ").trim();
            if (ref === undefined || projectId === undefined || (prompt === "" && attachments === undefined)) break;
            const peer = await findPeer(ref);
            const threadId = await spawn(peer, {
              projectId,
              prompt,
              title,
              hostId,
              workspace: hostId === undefined ? "project-default" : worktree ? "worktree" : "checkout",
              providerId,
              model,
              reasoningLevel,
              permissionMode,
              attachments,
            });
            const webUrl = `${peer.url}/threads/${threadId}`;
            return ok({ threadId, webUrl }, `Started ${threadId}\n${webUrl}`);
          }
          case "wait": {
            const options = [...params];
            const timeout = Number(takeOption(options, "--timeout") ?? "600");
            const [ref, threadId] = options;
            if (ref === undefined || threadId === undefined || !Number.isFinite(timeout)) break;
            const thread = await waitIdle(await findPeer(ref), threadId, timeout * 1000);
            return ok(thread, formatThread(thread));
          }
          case "requests": {
            const [ref, threadId] = params;
            if (ref === undefined || threadId === undefined) break;
            const body = await remoteRequest(await findPeer(ref), "GET", threadPath(threadId, "/interactions"));
            const list = toInteractions(body);
            return ok(
              list,
              list.length === 0
                ? "No pending requests."
                : list
                    .map((item) =>
                      [
                        `${item.id}  ${item.kind}  ${item.title}`,
                        item.detail,
                        ...item.questions.map(
                          (question) =>
                            `? ${question.prompt}${question.options.length === 0 ? "" : ` [${question.options.map((option) => option.label).join(" / ")}]`}`,
                        ),
                      ]
                        .filter((line) => line !== "")
                        .join("\n"),
                    )
                    .join("\n\n"),
            );
          }
          case "approve":
          case "deny": {
            const options = [...params];
            const session = takeFlag(options, "--session");
            const [ref, threadId, interactionId] = options;
            if (ref === undefined || threadId === undefined || interactionId === undefined) break;
            const peer = await findPeer(ref);
            const pending = toInteractions(
              await remoteRequest(peer, "GET", threadPath(threadId, "/interactions")),
            ).find((item) => item.id === interactionId);
            if (pending === undefined) return fail(`No pending request ${interactionId} on ${threadId}`);
            if (pending.kind !== "approval") {
              return fail(`${interactionId} is a ${pending.kind}; answer it in the Peers page`);
            }
            const resolution: Resolution =
              command === "deny"
                ? { decision: "deny" }
                : {
                    decision:
                      session && pending.decisions.includes("allow_for_session") ? "allow_for_session" : "allow_once",
                    grantedPermissions: pending.grantedPermissions ?? null,
                  };
            await resolveInteraction(peer, threadId, interactionId, resolution);
            return ok({ ok: true }, command === "deny" ? `Denied ${interactionId}` : `Approved ${interactionId}`);
          }
          case "answer": {
            const [ref, threadId, interactionId, ...answers] = params;
            if (ref === undefined || threadId === undefined || interactionId === undefined || answers.length === 0) break;
            const peer = await findPeer(ref);
            const pending = toInteractions(
              await remoteRequest(peer, "GET", threadPath(threadId, "/interactions")),
            ).find((item) => item.id === interactionId);
            if (pending === undefined) return fail(`No pending request ${interactionId} on ${threadId}`);
            if (pending.kind !== "user_question") return fail(`${interactionId} is not a question; use approve or deny`);
            if (answers.length !== pending.questions.length) {
              return fail(`${interactionId} has ${pending.questions.length} question(s); give one answer for each, in order`);
            }
            const resolved: Record<string, { selected: string[]; freeText?: string }> = {};
            pending.questions.forEach((question, index) => {
              const raw = answers[index] ?? "";
              const parts = question.multiSelect ? raw.split(",").map((part) => part.trim()) : [raw.trim()];
              const selected: string[] = [];
              const free: string[] = [];
              for (const part of parts) {
                const option = question.options.find(
                  (item) => item.value.toLowerCase() === part.toLowerCase() || item.label.toLowerCase() === part.toLowerCase(),
                );
                if (option !== undefined) selected.push(option.value);
                else if (part !== "") free.push(part);
              }
              if (free.length > 0 && !question.allowFreeText && question.options.length > 0) {
                throw new Error(`"${free.join(", ")}" is not a choice for "${question.prompt}"`);
              }
              resolved[question.id] = {
                selected: selected.slice(0, 4),
                ...(free.length === 0 ? {} : { freeText: free.join(", ") }),
              };
            });
            await resolveInteraction(peer, threadId, interactionId, { kind: "user_answer", answers: resolved });
            return ok({ ok: true }, `Answered ${interactionId}`);
          }
          case "stop": {
            const [ref, threadId] = params;
            if (ref === undefined || threadId === undefined) break;
            await stop(await findPeer(ref), threadId);
            return ok({ ok: true }, `Stopped ${threadId}`);
          }
        }
        return fail(usage);
      } catch (cause) {
        if (cause instanceof RemoteError || cause instanceof Error) return fail(cause.message);
        return fail(errorText(cause));
      }
    },
  });
}

// ---- Live updates -----------------------------------------------------------

interface Connection {
  socket: WebSocket | null;
  live: boolean;
  attempt: number;
  timer: ReturnType<typeof setTimeout> | null;
  peer: PeerCredential;
  subscribed: Set<string>;
  /** Fallback polling state, used while the stream is down. */
  polling: boolean;
  listPrint: Map<string, string> | null;
  seqs: Map<string, number>;
  nextListAt: number;
  nextThreadsAt: number;
}

type SocketCtor = new (url: string, init: { headers: Record<string, string> }) => WebSocket;

/**
 * Keeps one change stream per peer server open and turns its thread events
 * into debounced `peers-changed` signals for the page. The list stream is
 * always on; a thread's detail stream is on while someone looks at it
 * (each `thread_view` renews a short lease). When a stream is down it polls
 * the thread list and the watched threads' timeline position instead, and
 * signals the same way.
 */
class PeerWatcher {
  private readonly connections = new Map<string, Connection>();
  private readonly leases = new Map<string, Map<string, number>>();
  private readonly pending = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly interest = new Map<string, number>();
  private stopped = false;

  constructor(private readonly publish: (change: PeersChange) => void) {}

  isLive(peerId: string): boolean {
    return this.connections.get(peerId)?.live === true;
  }

  /** Someone is looking at this peer's threads; keep its fallback polling on. */
  touch(peerId: string): void {
    this.interest.set(peerId, Date.now() + INTEREST_MS);
  }

  watch(peerId: string, threadId: string): void {
    this.touch(peerId);
    let threads = this.leases.get(peerId);
    if (threads === undefined) {
      threads = new Map();
      this.leases.set(peerId, threads);
    }
    threads.set(threadId, Date.now() + WATCH_LEASE_MS);
    const connection = this.connections.get(peerId);
    if (connection !== undefined) this.syncSubscriptions(connection);
  }

  async run(signal: AbortSignal, discover: () => Promise<PeerCredential[]>): Promise<void> {
    this.stopped = false;
    const refresh = async () => {
      let found: PeerCredential[] = [];
      try {
        found = await discover();
      } catch {
        return;
      }
      const ids = new Set(found.map((peer) => peer.id));
      for (const [id, connection] of this.connections) {
        if (!ids.has(id)) {
          this.close(connection);
          this.connections.delete(id);
        }
      }
      for (const peer of found) {
        const existing = this.connections.get(peer.id);
        if (existing === undefined) {
          const connection: Connection = {
            socket: null,
            live: false,
            attempt: 0,
            timer: null,
            peer,
            subscribed: new Set(),
            polling: false,
            listPrint: null,
            seqs: new Map(),
            nextListAt: 0,
            nextThreadsAt: 0,
          };
          this.connections.set(peer.id, connection);
          this.connect(connection);
        } else {
          existing.peer = peer;
        }
      }
    };
    await refresh();
    const ticker = setInterval(() => {
      void refresh();
      for (const connection of this.connections.values()) {
        this.ping(connection);
        this.syncSubscriptions(connection);
      }
    }, Math.min(PING_MS, REDISCOVER_MS));
    const poller = setInterval(() => {
      for (const connection of this.connections.values()) void this.pollChanges(connection);
    }, POLL_TICK_MS);
    await new Promise<void>((resolve) => {
      if (signal.aborted) resolve();
      else signal.addEventListener("abort", () => resolve(), { once: true });
    });
    this.stopped = true;
    clearInterval(ticker);
    clearInterval(poller);
    for (const timer of this.pending.values()) clearTimeout(timer);
    this.pending.clear();
    for (const connection of this.connections.values()) this.close(connection);
    this.connections.clear();
  }

  private connect(connection: Connection): void {
    if (this.stopped) return;
    const Socket = (globalThis as { WebSocket?: unknown }).WebSocket as SocketCtor | undefined;
    if (Socket === undefined) return;
    let socket: WebSocket;
    try {
      socket = new Socket(webSocketUrl(connection.peer), { headers: webSocketHeaders(connection.peer) });
    } catch {
      this.scheduleReconnect(connection);
      return;
    }
    connection.socket = socket;
    connection.subscribed = new Set();
    socket.addEventListener("open", () => {
      if (connection.socket !== socket) return;
      connection.live = true;
      connection.attempt = 0;
      this.send(connection, { type: "subscribe", targets: [{ kind: "thread-list" }] });
      this.syncSubscriptions(connection);
      this.signal({ serverId: connection.peer.id, threadId: null }, 0);
    });
    socket.addEventListener("message", (event) => {
      if (connection.socket !== socket) return;
      this.onMessage(connection, event.data);
    });
    socket.addEventListener("error", () => {
      // "close" follows and handles the reconnect.
    });
    socket.addEventListener("close", () => {
      if (connection.socket !== socket) return;
      const wasLive = connection.live;
      connection.socket = null;
      connection.live = false;
      if (wasLive) this.signal({ serverId: connection.peer.id, threadId: null }, 0);
      this.scheduleReconnect(connection);
    });
  }

  private activeLeases(peerId: string): string[] {
    const now = Date.now();
    const leases = this.leases.get(peerId);
    if (leases === undefined) return [];
    return [...leases.entries()].filter(([, until]) => until > now).map(([threadId]) => threadId);
  }

  /** Fallback change detection for a peer whose stream is down. */
  private async pollChanges(connection: Connection): Promise<void> {
    if (this.stopped || connection.live || connection.polling) return;
    const peerId = connection.peer.id;
    const now = Date.now();
    if ((this.interest.get(peerId) ?? 0) <= now) {
      connection.listPrint = null;
      connection.seqs.clear();
      return;
    }
    const watched = this.activeLeases(peerId).slice(0, POLL_MAX_THREADS);
    const dueList = now >= connection.nextListAt;
    const dueThreads = watched.length > 0 && now >= connection.nextThreadsAt;
    if (!dueList && !dueThreads) return;
    connection.polling = true;
    try {
      if (dueList) {
        const query = new URLSearchParams({ limit: "80", archived: "false", hasParent: "false" });
        const rows = asArray(await remoteRequest(connection.peer, "GET", `/api/v1/threads?${query}`), "threads");
        const next = new Map<string, string>();
        for (const row of rows) {
          if (typeof row.id !== "string") continue;
          next.set(
            row.id,
            [row.status, row.updatedAt, row.lastReadAt, row.hasPendingInteraction, row.queuedWork, row.title, row.visibility]
              .map((value) => JSON.stringify(value ?? null))
              .join("|"),
          );
        }
        const previous = connection.listPrint;
        connection.listPrint = next;
        if (previous !== null) {
          const changed = [...next.entries()]
            .filter(([id, print]) => previous.get(id) !== print)
            .map(([id]) => id);
          const removed = [...previous.keys()].some((id) => !next.has(id));
          if (changed.length > 0 || removed) this.signal({ serverId: peerId, threadId: null });
          for (const id of changed.slice(0, 20)) this.signal({ serverId: peerId, threadId: id });
        }
        connection.nextListAt = Date.now() + (watched.length > 0 ? POLL_LIST_WATCHING_MS : POLL_LIST_MS);
      }
      if (dueThreads) {
        for (const threadId of watched) {
          const query = new URLSearchParams({ segmentLimit: "1", deferContent: "true" });
          const timeline = await remoteRequest(
            connection.peer,
            "GET",
            `/api/v1/threads/${encodeURIComponent(threadId)}/timeline?${query}`,
          );
          const maxSeq =
            timeline !== null && typeof timeline === "object" ? (timeline as { maxSeq?: unknown }).maxSeq : undefined;
          if (typeof maxSeq !== "number") continue;
          const previous = connection.seqs.get(threadId);
          connection.seqs.set(threadId, maxSeq);
          if (previous !== undefined && previous !== maxSeq) this.signal({ serverId: peerId, threadId });
        }
        for (const threadId of connection.seqs.keys()) {
          if (!watched.includes(threadId)) connection.seqs.delete(threadId);
        }
        connection.nextThreadsAt = Date.now() + POLL_THREAD_MS;
      }
    } catch {
      const retry = Date.now() + POLL_ERROR_BACKOFF_MS;
      connection.nextListAt = retry;
      connection.nextThreadsAt = retry;
    } finally {
      connection.polling = false;
    }
  }

  private scheduleReconnect(connection: Connection): void {
    if (this.stopped || connection.timer !== null) return;
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * 2 ** connection.attempt);
    connection.attempt += 1;
    connection.timer = setTimeout(() => {
      connection.timer = null;
      if (this.connections.get(connection.peer.id) === connection) this.connect(connection);
    }, delay);
  }

  private close(connection: Connection): void {
    if (connection.timer !== null) clearTimeout(connection.timer);
    connection.timer = null;
    const socket = connection.socket;
    connection.socket = null;
    connection.live = false;
    try {
      socket?.close();
    } catch {
      // already closed
    }
  }

  private send(connection: Connection, message: unknown): void {
    const socket = connection.socket;
    if (socket === null || socket.readyState !== 1) return;
    try {
      socket.send(JSON.stringify(message));
    } catch {
      // the close handler reconnects
    }
  }

  private ping(connection: Connection): void {
    this.send(connection, { type: "ping" });
  }

  private syncSubscriptions(connection: Connection): void {
    if (!connection.live) return;
    const now = Date.now();
    const leases = this.leases.get(connection.peer.id) ?? new Map<string, number>();
    const wanted = new Set<string>();
    for (const [threadId, until] of leases) {
      if (until > now) wanted.add(threadId);
      else leases.delete(threadId);
    }
    const targets = (threadId: string) => [
      { kind: "thread-detail", threadId },
      { kind: "thread-timeline", threadId, segmentLimit: TIMELINE_SEGMENTS, deferContent: false },
    ];
    const add = [...wanted].filter((id) => !connection.subscribed.has(id));
    const drop = [...connection.subscribed].filter((id) => !wanted.has(id));
    if (add.length > 0) this.send(connection, { type: "subscribe", targets: add.flatMap(targets) });
    if (drop.length > 0) this.send(connection, { type: "unsubscribe", targets: drop.flatMap(targets) });
    connection.subscribed = wanted;
  }

  private onMessage(connection: Connection, data: unknown): void {
    let message: unknown;
    try {
      message = JSON.parse(typeof data === "string" ? data : String(data));
    } catch {
      return;
    }
    if (message === null || typeof message !== "object") return;
    const { type, entity, id } = message as { type?: unknown; entity?: unknown; id?: unknown };
    if (type !== "changed") return;
    if (entity === "thread") {
      this.signal({ serverId: connection.peer.id, threadId: typeof id === "string" ? id : null });
    } else if (entity === "project" || entity === "host") {
      this.signal({ serverId: connection.peer.id, threadId: null });
    }
  }

  /** Coalesce bursts (a streaming turn sends many events) into one signal. */
  private signal(change: PeersChange, delay = PUBLISH_DEBOUNCE_MS): void {
    const key = `${change.serverId}\n${change.threadId ?? ""}`;
    if (this.pending.has(key)) return;
    this.pending.set(
      key,
      setTimeout(() => {
        this.pending.delete(key);
        if (this.stopped) return;
        try {
          this.publish(change);
        } catch {
          // publishing is best effort
        }
      }, delay),
    );
  }
}
