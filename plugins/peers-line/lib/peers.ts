// The other machines' threads, read from the Peers plugin when it is
// installed. Without Peers the list shows this computer's threads only.
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { useSdk } from "@get-bb/plugin-sdk/app";
import { z } from "zod";
// Types only: Peers lives in this repository, but it is a separate plugin and
// may be a different version, so nothing of it is bundled here.
import type { PEERS_PROVIDER_ID as PeersProviderId } from "../../peers/bridge/target";
import type { PeerServer as PeersServer, RemoteThread, ThreadTarget, rpcContract } from "../../peers/contract";

const PEERS_PLUGIN_ID = "peers";
/** The agent Peers registers; its threads run on another machine. */
export const PEERS_PROVIDER_ID: typeof PeersProviderId = "peers";
/** bb's implicit personal project, the same id on every server. */
export const PERSONAL_PROJECT_ID = "proj_personal";

const POLL_MS = 10_000;
/** Archived (settled) threads change less often; read them every few polls. */
const ARCHIVED_EVERY = 3;

const serverSchema = z.looseObject({
  id: z.string(),
  label: z.string(),
  ok: z.boolean(),
  error: z.string().nullable(),
});

const threadSchema = z.looseObject({
  id: z.string(),
  title: z.string(),
  status: z.string(),
  indicator: z.string(),
  activityAt: z.number(),
  projectId: z.string().nullable(),
  projectName: z.string().nullable(),
  providerId: z.string().nullable(),
  machineName: z.string().nullable(),
  parentThreadId: z.string().nullable(),
  /** Missing from older Peers versions. */
  archivedAt: z.number().nullable().optional(),
});

const targetSchema = z.looseObject({
  serverId: z.string(),
  serverLabel: z.string(),
  providerId: z.string().nullable(),
  remoteThreadId: z.string().nullable(),
});

export type PeerServer = z.infer<typeof serverSchema>;
export type PeerThread = z.infer<typeof threadSchema>;
export type PeerTarget = z.infer<typeof targetSchema>;

// The schemas stay loose for older Peers versions; these stop the build when
// Peers' own types no longer fit them.
type Fits<Actual extends Expected, Expected> = Actual;
export type PeersFit = [
  Fits<PeersServer, PeerServer>,
  Fits<RemoteThread, PeerThread>,
  Fits<ThreadTarget, PeerTarget>,
];

type PeersRpc = typeof rpcContract;
type PeersMethod = Extract<keyof PeersRpc, string>;
/** What a Peers RPC method takes, from Peers' contract. */
export type PeersInput<Method extends PeersMethod> = z.input<PeersRpc[Method]["input"]>;

export interface ServerThreads {
  server: PeerServer;
  threads: PeerThread[];
  /** Its archived (settled) threads, newest first. */
  archived: PeerThread[];
  error: string | null;
}

type Sdk = ReturnType<typeof useSdk>;

function callPeers<Method extends PeersMethod, T>(
  sdk: Sdk,
  method: Method,
  input: PeersInput<Method>,
  outputSchema: z.ZodType<T>,
): Promise<T> {
  return sdk.plugins.callRpc({ pluginId: PEERS_PLUGIN_ID, method, input: input as never, outputSchema });
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

const listSchema = z.object({ threads: z.array(threadSchema) });

/**
 * Every peer server with its threads, read every few seconds and when the
 * window regains focus. Null until the first read; an empty list when Peers
 * is not installed or has no peers. `refresh()` reads everything now,
 * archived threads included.
 */
export function usePeerThreads(): { state: ServerThreads[] | null; refresh: () => void } {
  const sdk = useSdk();
  const [state, setState] = useState<ServerThreads[] | null>(null);
  const running = useRef(false);
  const again = useRef(false);
  const round = useRef(0);
  const archivedCache = useRef(new Map<string, PeerThread[]>());
  const load = useCallback(
    async (withArchived: boolean) => {
      if (running.current) {
        again.current ||= withArchived;
        return;
      }
      running.current = true;
      const readArchived = withArchived || round.current % ARCHIVED_EVERY === 0;
      round.current += 1;
      try {
        const { servers } = await callPeers(sdk, "servers_list", null, z.object({ servers: z.array(serverSchema) }));
        const next = await Promise.all(
          servers.map(async (server): Promise<ServerThreads> => {
            const cachedArchived = archivedCache.current.get(server.id) ?? [];
            if (!server.ok) return { server, threads: [], archived: cachedArchived, error: server.error };
            try {
              const [active, archived] = await Promise.all([
                callPeers(sdk, "threads_list", { serverId: server.id }, listSchema),
                readArchived
                  ? callPeers(sdk, "threads_list", { serverId: server.id, archived: true }, listSchema).catch(() => null)
                  : Promise.resolve(null),
              ]);
              if (archived !== null) archivedCache.current.set(server.id, archived.threads);
              return {
                server,
                threads: active.threads,
                archived: archived?.threads ?? cachedArchived,
                error: null,
              };
            } catch (cause) {
              return { server, threads: [], archived: cachedArchived, error: errorText(cause) };
            }
          }),
        );
        setState(next);
      } catch {
        // Peers is not installed, or not ready: list this computer only.
        setState([]);
      } finally {
        running.current = false;
        if (again.current) {
          again.current = false;
          void load(true);
        }
      }
    },
    [sdk],
  );
  useEffect(() => {
    void load(true);
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void load(false);
    }, POLL_MS);
    const onFocus = () => void load(false);
    window.addEventListener("focus", onFocus);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [load]);
  const refresh = useCallback(() => void load(true), [load]);
  return { state, refresh };
}

/** Archive (settle) or unarchive a thread on another computer. */
export async function setPeerArchived(
  sdk: Sdk,
  peer: { serverId: string; threadId: string },
  archived: boolean,
): Promise<void> {
  await callPeers(sdk, "thread_archive", { ...peer, archived }, z.object({ ok: z.boolean() }));
}

interface CachedTarget {
  target: PeerTarget | null;
  /** The thread's updatedAt when this was read; a later one re-reads an incomplete target. */
  version: number;
}

const targetCache = new Map<string, CachedTarget>();
const targetLoading = new Set<string>();
const targetListeners = new Set<() => void>();

function needsLoad(id: string, version: number): boolean {
  if (targetLoading.has(id)) return false;
  const cached = targetCache.get(id);
  if (cached === undefined) return true;
  // Until the peer has created the thread its id is unknown; look again when
  // the local thread changes.
  const complete = cached.target !== null && cached.target.remoteThreadId !== null;
  return !complete && version > cached.version;
}

/** Which peer thread each local Peers thread follows, and on which machine. */
export function useThreadTargets(threads: readonly { id: string; version: number }[]): ReadonlyMap<string, PeerTarget> {
  const sdk = useSdk();
  const [revision, bump] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    targetListeners.add(bump);
    return () => {
      targetListeners.delete(bump);
    };
  }, []);
  const key = threads.map((thread) => `${thread.id}@${thread.version}`).join(",");
  useEffect(() => {
    const wanted =
      key === ""
        ? []
        : key.split(",").map((entry) => {
            const at = entry.lastIndexOf("@");
            return { id: entry.slice(0, at), version: Number(entry.slice(at + 1)) || 0 };
          });
    const missing = wanted.filter(({ id, version }) => needsLoad(id, version));
    if (missing.length === 0) return;
    for (const { id } of missing) targetLoading.add(id);
    callPeers(
      sdk,
      "thread_targets",
      { threadIds: missing.map(({ id }) => id) },
      z.object({ targets: z.record(z.string(), targetSchema.nullable()) }),
    )
      .then(({ targets }) => {
        for (const { id, version } of missing) targetCache.set(id, { target: targets[id] ?? null, version });
      })
      .catch(() => undefined)
      .finally(() => {
        for (const { id } of missing) targetLoading.delete(id);
        for (const listener of targetListeners) listener();
      });
  }, [key, sdk]);
  return useMemo(() => {
    const map = new Map<string, PeerTarget>();
    for (const [id, cached] of targetCache) if (cached.target !== null) map.set(id, cached.target);
    return map;
  }, [revision, key]);
}

/** Open a peer thread here as an ordinary thread (created on first open). */
export async function openPeerThread(
  sdk: Sdk,
  server: { id: string; label: string },
  thread: PeerThread,
): Promise<string> {
  const { threadId } = await callPeers(
    sdk,
    "thread_mirror",
    { serverId: server.id, threadId: thread.id },
    z.object({ threadId: z.string() }),
  );
  targetCache.set(threadId, {
    target: { serverId: server.id, serverLabel: server.label, providerId: thread.providerId, remoteThreadId: thread.id },
    version: Number.MAX_SAFE_INTEGER,
  });
  for (const listener of targetListeners) listener();
  return threadId;
}
