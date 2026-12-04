// Peers — run threads on the other bb servers this machine is connected to,
// as ordinary threads here: the Peers agent, opening a peer's thread here,
// and where each such thread runs.
import { join } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { PEERS_CHANGED, rpcContract } from "./contract";
import type { PeerServer, PeersChange, RemoteThread, ThreadTarget } from "./contract";
import {
  DirectoryCache,
  asArray,
  discoverPeers,
  hostOf,
  machinesDir,
  remoteRequest,
  serverInfo,
  spawnedThreadId,
  toExecutionOptions,
  toRemoteThread,
  unwrapThread,
  webSocketTarget,
  type PeerCredential,
} from "./remote";
import {
  forgetRoute,
  learnedFromConfig,
  onRouteChange,
  routeFailed,
  writeChoice,
  writeLearned,
  type PeerRoute,
  type RouteKind,
} from "./routes";
import { createConnect } from "./connect";
import { createNewThread } from "./new-thread";
import { createPluginBridge } from "./plugin-bridge";
import { languageSetting } from "./lib/shared/language";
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

/** The permission modes a Peers thread offers, narrowest first. */
const PEER_PERMISSION_MODES = ["accept-edits", "auto", "full"] as const;
type PeerPermissionMode = (typeof PEER_PERMISSION_MODES)[number];

const THREAD_PAGE = 80;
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
const POLL_LIST_MS = 8_000;
const POLL_ERROR_BACKOFF_MS = 15_000;
// Each peer's routes (bb connect, Tailscale, ...) are read from its
// /api/v1/system/config this often, and sooner after a failure.
const LEARN_TICK_MS = 30_000;
const LEARN_MS = 3 * 60_000;
const LEARN_RETRY_MS = 60_000;

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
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
    // Read by the app; see lib/i18n.ts.
    language: languageSetting,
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
      permissionModes: [...PEER_PERMISSION_MODES],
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

  const connect = createConnect(bb, {
    peers,
    dir,
    changed: (serverId) => bb.realtime.publish(PEERS_CHANGED, { serverId, threadId: null } satisfies PeersChange),
    label: async (peer) => (await directoryOf(peer))?.label ?? hostOf(peer.url),
    disconnected: (serverId) => {
      watcher.drop(serverId);
      forgetRoute(serverId);
    },
  });

  // ---- New thread: every project on every machine (the sidebar's picker) ------
  const newThread = createNewThread(bb, { peers, directory });

  // ---- Other plugins reaching their counterpart on a connected computer ------
  const pluginBridge = createPluginBridge(bb, { peers, findPeer, directory });

  /** A peer's name without asking it, since one being disconnected may be asleep or gone. */
  function knownLabel(peer: PeerCredential): string {
    return directory.peek(peer.id)?.label ?? hostOf(peer.url);
  }

  // ---- Routes -------------------------------------------------------------------
  // Learn how each peer can be reached (bb connect, Tailscale, its own domain)
  // from its own list, and save it beside the peer's credentials, where the
  // provider bridge processes read it too (see routes.ts).
  const learnedAt = new Map<string, number>();
  async function learnRoutes(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      for (const peer of await peers().catch(() => [] as PeerCredential[])) {
        if (signal.aborted) break;
        if (Date.now() - (learnedAt.get(peer.id) ?? 0) < LEARN_MS) continue;
        try {
          const learned = learnedFromConfig(await remoteRequest(peer, "GET", "/api/v1/system/config"));
          if (learned !== null && (await writeLearned(join(dir, peer.id), learned))) {
            forgetRoute(peer.id);
            bb.log.info(
              `Peers: ${peer.id} can be reached via ${learned.routes.map((route) => `${route.name} (${route.url})`).join(", ") || "its joined address only"}`,
            );
          }
          learnedAt.set(peer.id, Date.now());
        } catch {
          learnedAt.set(peer.id, Date.now() - LEARN_MS + LEARN_RETRY_MS);
        }
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, LEARN_TICK_MS);
        signal.addEventListener("abort", () => {
          clearTimeout(timer);
          resolve();
        }, { once: true });
      });
    }
  }

  /** Reach a peer only one way, or (null) by whichever answers; takes effect now. */
  async function useRoute(ref: string, use: RouteKind | null): Promise<PeerCredential> {
    const peer = await findPeer(ref);
    if (use !== null && !peer.options.some((option) => option.kind === use)) {
      throw new Error(`${hostOf(peer.url)} cannot be reached that way now`);
    }
    await writeChoice(join(dir, peer.id), use);
    forgetRoute(peer.id);
    const updated = (await peers()).find((candidate) => candidate.id === peer.id) ?? peer;
    watcher.update(updated);
    bb.realtime.publish(PEERS_CHANGED, { serverId: peer.id, threadId: null } satisfies PeersChange);
    return updated;
  }

  bb.rpc.register(rpcContract, {
    ...connect.handlers,
    ...newThread.handlers,
    ...pluginBridge.handlers,
    servers_list: async () => ({ servers: await listServers() }),
    server_disconnect: async ({ serverId }) => {
      const peer = await findPeer(serverId);
      return connect.disconnect(peer, knownLabel(peer)).job;
    },
    route_use: async ({ serverId, use }) => {
      await useRoute(serverId, use);
      return { ok: true };
    },
    threads_list: async ({ serverId, archived }) => ({
      threads: await listThreads(await findPeer(serverId), archived ?? false),
    }),
    thread_mirror: async ({ serverId, threadId }) => mirrorThread(await findPeer(serverId), threadId),
    thread_archive: async ({ serverId, threadId, archived }) => {
      const peer = await findPeer(serverId);
      await remoteRequest(peer, "POST", threadPath(threadId, archived ? "/archive-all" : "/unarchive"));
      watcher.touch(peer.id);
      bb.realtime.publish(PEERS_CHANGED, { serverId: peer.id, threadId: null } satisfies PeersChange);
      return { ok: true };
    },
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

  /**
   * The model and permission mode the peer thread last ran with, else its
   * agent's default model there and the narrowest mode both sides take.
   */
  async function peerExecutionOf(peer: PeerCredential, threadId: string, providerId: string, projectId: string) {
    const { model, permissionMode } = await lastExecutionOf(peer, threadId);
    if (model !== null && permissionMode !== null) return { model, permissionMode };
    try {
      const options = await executionOptions(peer, { projectId, providerId });
      const modes = options.providers.find((provider) => provider.id === providerId)?.permissionModes ?? [];
      return {
        model: model ?? (options.models.find((candidate) => candidate.isDefault) ?? options.models[0])?.id ?? null,
        permissionMode: permissionMode ?? PEER_PERMISSION_MODES.find((mode) => modes.includes(mode)) ?? null,
      };
    } catch {
      return { model, permissionMode };
    }
  }

  /** What the peer thread's latest turn asked for. */
  async function lastExecutionOf(
    peer: PeerCredential,
    threadId: string,
  ): Promise<{ model: string | null; permissionMode: PeerPermissionMode | null }> {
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
          const data = event.data as { execution?: { model?: unknown; permissionMode?: unknown } } | undefined;
          const model = data?.execution?.model;
          if (typeof model !== "string" || model === "") continue;
          const mode = data?.execution?.permissionMode;
          return {
            model,
            permissionMode: PEER_PERMISSION_MODES.find((candidate) => candidate === mode) ?? null,
          };
        }
        end = after;
      }
    } catch {
      // fall back to the agent's defaults
    }
    return { model: null, permissionMode: null };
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
        if (!thread.deletedAt) {
          // Settled (archived) here earlier: bring the same thread back.
          if (thread.archivedAt) await bb.sdk.threads.unarchive({ threadId: known }).catch(() => undefined);
          return { threadId: known, created: false };
        }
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
      // No matching project here: the thread still runs on the peer, so the
      // personal project can hold it.
      local ??= { id: PERSONAL_PROJECT_ID };
    }
    const { model, permissionMode } = await peerExecutionOf(peer, remoteThreadId, providerId, remoteProjectId);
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
      // The mode it runs with there, so the next message here does not ask
      // for one its agent refuses (TAKT takes only accept-edits and full).
      ...(permissionMode === null ? {} : { permissionMode }),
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
  bb.background.service("invite-sweep", {
    start: (signal) => connect.run(signal),
  });
  bb.background.service("peer-routes", {
    start: (signal) => learnRoutes(signal),
  });

  // ---- `bb peers` -------------------------------------------------------
  // Threads on other machines are ordinary threads here (Peers agent), so
  // agents use `bb thread`; this only says which servers are connected.
  bb.cli.register({
    name: "peers",
    summary: "List the other bb servers this machine is connected to",
    commands: [
      { name: "servers", summary: "List peer servers", usage: "bb peers servers [--json]" },
      {
        name: "route",
        summary: "Reach a peer server only one way, or by whichever answers",
        usage: "bb peers route <server> auto|tailscale|bb-connect",
      },
      {
        name: "disconnect",
        summary: "Stop and remove the machine service this computer runs for a peer server",
        usage: "bb peers disconnect <server> --yes [--json]",
      },
    ],
    async run(argv) {
      const args = [...argv];
      const json = args.includes("--json");
      const [command, ...rest] = args.filter((arg) => arg !== "--json");
      const usage = [
        "Usage: bb peers servers [--json]",
        "       bb peers route <server> auto|tailscale|bb-connect",
        "       bb peers disconnect <server> --yes [--json]",
      ].join("\n");
      if (command === "disconnect") {
        const ref = rest.find((arg) => arg !== "--yes");
        if (ref === undefined) return { exitCode: 1, stdout: usage };
        try {
          const peer = await findPeer(ref);
          const label = knownLabel(peer);
          if (!rest.includes("--yes")) {
            return {
              exitCode: 1,
              stderr: `This stops and removes the machine service this computer runs for ${label} (${peer.id}) and deletes its folder in ${dir}, so ${label}'s threads no longer open here. Run again with --yes to go ahead.`,
            };
          }
          const { job, done } = connect.disconnect(peer, label);
          await done;
          if (json) return { exitCode: job.state === "done" ? 0 : 1, stdout: JSON.stringify(job, null, 2) };
          if (job.state === "done") {
            return {
              exitCode: 0,
              stdout: `Disconnected from ${label}. ${label} still lists this computer under Settings → Machines; remove it there.`,
            };
          }
          return { exitCode: 1, stderr: [job.error ?? "Could not disconnect", ...job.log.slice(-10)].join("\n") };
        } catch (cause) {
          return { exitCode: 1, stderr: errorText(cause) };
        }
      }
      if (command === "route") {
        const [ref, way] = rest;
        if (ref === undefined || way === undefined) return { exitCode: 1, stdout: usage };
        try {
          const peer = await findPeer(ref);
          const plain = (text: string) => text.toLowerCase().replace(/[\s_-]+/gu, "");
          const wanted = plain(way);
          const aliases: Record<string, RouteKind> = {
            tailscale: "private-overlay",
            bbconnect: "relay",
            relay: "relay",
            local: "local-network",
            localnetwork: "local-network",
            custom: "custom",
          };
          const use =
            wanted === "auto" || wanted === "automatic"
              ? null
              : (peer.options.find((option) => plain(option.name) === wanted || plain(option.kind) === wanted)?.kind ??
                aliases[wanted]);
          const ways = ["auto", ...peer.options.map((option) => option.name)].join(", ");
          if (use === undefined) return { exitCode: 1, stderr: `Unknown way "${way}". ${peer.id} can be reached by: ${ways}` };
          const updated = await useRoute(peer.id, use);
          const name = updated.options.find((option) => option.kind === use)?.name;
          return {
            exitCode: 0,
            stdout: use === null ? `${peer.id}: whichever way answers (${ways})` : `${peer.id}: ${name ?? use} only`,
          };
        } catch (cause) {
          return { exitCode: 1, stderr: errorText(cause) };
        }
      }
      if (command !== "servers") {
        return { exitCode: command === undefined || command === "help" ? 0 : 1, stdout: usage };
      }
      try {
        const servers = await listServers();
        if (json) return { exitCode: 0, stdout: JSON.stringify(servers, null, 2) };
        if (servers.length === 0) return { exitCode: 0, stdout: `No peer servers in ${dir}.` };
        return {
          exitCode: 0,
          stdout: servers
            .map(
              (server) =>
                `${server.id}  ${server.label}  ${server.ok ? `ok${server.route === null ? "" : ` via ${server.route}`}` : `error: ${server.error}`}${server.use === null ? "" : " (chosen)"}`,
            )
            .join("\n"),
        };
      } catch (cause) {
        return { exitCode: 1, stderr: errorText(cause) };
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
  /** The route the stream was opened on. */
  route: PeerRoute | null;
  /** Fallback polling state, used while the stream is down. */
  polling: boolean;
  listPrint: Map<string, string> | null;
  nextListAt: number;
}

type SocketCtor = new (url: string, init: { headers: Record<string, string> }) => WebSocket;

function routeKey(peer: PeerCredential): string {
  return peer.routes.map((route) => route.url).join(" ");
}

/**
 * Keeps one change stream per peer server open and turns its thread-list
 * events into debounced `peers-changed` signals for the pages. When a stream
 * is down it polls the thread list instead, while someone is looking.
 */
class PeerWatcher {
  private readonly connections = new Map<string, Connection>();
  private readonly pending = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly interest = new Map<string, number>();
  private stopped = false;

  constructor(private readonly publish: (change: PeersChange) => void) {}

  isLive(peerId: string): boolean {
    return this.connections.get(peerId)?.live === true;
  }

  /** Stop watching a peer this computer no longer connects to. */
  drop(peerId: string): void {
    const connection = this.connections.get(peerId);
    if (connection !== undefined) this.close(connection);
    this.connections.delete(peerId);
    this.interest.delete(peerId);
  }

  /** Someone is looking at this peer's threads; keep its fallback polling on. */
  touch(peerId: string): void {
    this.interest.set(peerId, Date.now() + INTEREST_MS);
  }

  async run(signal: AbortSignal, discover: () => Promise<PeerCredential[]>): Promise<void> {
    this.stopped = false;
    // A peer now reached another way: open its stream there right away
    // (bb connect does not carry the stream; a tailnet address does).
    const unsubscribe = onRouteChange((peerId) => {
      const connection = this.connections.get(peerId);
      if (connection !== undefined && !connection.live) this.reconnectNow(connection);
    });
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
      for (const peer of found) this.update(peer);
    };
    await refresh();
    const ticker = setInterval(() => {
      void refresh();
      for (const connection of this.connections.values()) this.ping(connection);
    }, Math.min(PING_MS, REDISCOVER_MS));
    const poller = setInterval(() => {
      for (const connection of this.connections.values()) void this.pollChanges(connection);
    }, POLL_TICK_MS);
    await new Promise<void>((resolve) => {
      if (signal.aborted) resolve();
      else signal.addEventListener("abort", () => resolve(), { once: true });
    });
    this.stopped = true;
    unsubscribe();
    clearInterval(ticker);
    clearInterval(poller);
    for (const timer of this.pending.values()) clearTimeout(timer);
    this.pending.clear();
    for (const connection of this.connections.values()) this.close(connection);
    this.connections.clear();
  }

  /** A peer as found now: start watching it, or follow a change in how it is reached. */
  update(peer: PeerCredential): void {
    const existing = this.connections.get(peer.id);
    if (existing === undefined) {
      const connection: Connection = {
        socket: null,
        live: false,
        attempt: 0,
        timer: null,
        peer,
        route: null,
        polling: false,
        listPrint: null,
        nextListAt: 0,
      };
      this.connections.set(peer.id, connection);
      this.connect(connection);
      return;
    }
    const moved = routeKey(existing.peer) !== routeKey(peer);
    existing.peer = peer;
    if (!moved) return;
    // The stream is on a route no longer used (another way was chosen): drop it
    // and open it again on what is used now.
    const route = existing.route;
    const socket = existing.socket;
    if (socket !== null && route !== null && !peer.routes.some((candidate) => candidate.url === route.url)) {
      const wasLive = existing.live;
      existing.socket = null;
      existing.live = false;
      try {
        socket.close();
      } catch {
        // already closed
      }
      if (wasLive) this.signal({ serverId: peer.id, threadId: null }, 0);
      this.reconnectNow(existing);
      return;
    }
    // A new way to reach it (a tailnet address just learned, say): try the stream there now.
    if (!existing.live) this.reconnectNow(existing);
  }

  private connect(connection: Connection): void {
    void this.open(connection);
  }

  private reconnectNow(connection: Connection): void {
    if (this.stopped) return;
    if (connection.timer !== null) clearTimeout(connection.timer);
    connection.timer = null;
    connection.attempt = 0;
    this.connect(connection);
  }

  private async open(connection: Connection): Promise<void> {
    if (this.stopped) return;
    const Socket = (globalThis as { WebSocket?: unknown }).WebSocket as SocketCtor | undefined;
    if (Socket === undefined) return;
    const previous = connection.socket;
    let socket: WebSocket;
    try {
      const target = await webSocketTarget(connection.peer);
      // Closed, replaced, or already reconnected while the route was chosen.
      if (this.stopped || this.connections.get(connection.peer.id) !== connection || connection.socket !== previous) return;
      connection.route = target.route;
      socket = new Socket(target.url, { headers: target.headers });
    } catch {
      this.scheduleReconnect(connection);
      return;
    }
    try {
      previous?.close();
    } catch {
      // already closed
    }
    connection.socket = socket;
    socket.addEventListener("open", () => {
      if (connection.socket !== socket) return;
      connection.live = true;
      connection.attempt = 0;
      this.send(connection, { type: "subscribe", targets: [{ kind: "thread-list" }] });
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
      if (wasLive) {
        this.signal({ serverId: connection.peer.id, threadId: null }, 0);
        // A stream that was up dropped: its route may be down, so choose again.
        if (connection.route !== null) routeFailed(connection.peer, connection.route);
      }
      this.scheduleReconnect(connection);
    });
  }

  /** Fallback change detection for a peer whose stream is down. */
  private async pollChanges(connection: Connection): Promise<void> {
    if (this.stopped || connection.live || connection.polling) return;
    const peerId = connection.peer.id;
    const now = Date.now();
    if ((this.interest.get(peerId) ?? 0) <= now) {
      connection.listPrint = null;
      return;
    }
    if (now < connection.nextListAt) return;
    connection.polling = true;
    try {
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
        const changed = [...next.entries()].some(([id, print]) => previous.get(id) !== print);
        const removed = [...previous.keys()].some((id) => !next.has(id));
        if (changed || removed) this.signal({ serverId: peerId, threadId: null });
      }
      connection.nextListAt = Date.now() + POLL_LIST_MS;
    } catch {
      connection.nextListAt = Date.now() + POLL_ERROR_BACKOFF_MS;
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
