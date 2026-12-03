// Data hooks shared by the Peers sidebar and the all-machines thread list.
import { useCallback, useEffect, useMemo, useReducer, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { PeerServer, RemoteThread, ThreadTarget, rpcContract } from "@/contract";
import { errorText, useCoalescedLoader, usePeersChanges, usePolling } from "./shared";

const LIST_POLL_MS = 30_000;
const LIST_LIVE_POLL_MS = 90_000;
const LIST_MIN_GAP_MS = 1_500;

export interface ServerThreads {
  server: PeerServer;
  threads: RemoteThread[] | null;
  error: string | null;
}

/** Every peer server with its threads, refreshed on peer changes and on a timer. */
export function usePeerThreads() {
  const rpc = useRpc<typeof rpcContract>();
  const [state, setState] = useState<ServerThreads[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      const { servers } = await rpc.call("servers_list", null);
      const next = await Promise.all(
        servers.map(async (server): Promise<ServerThreads> => {
          if (!server.ok) return { server, threads: null, error: server.error };
          try {
            const { threads } = await rpc.call("threads_list", { serverId: server.id });
            return { server, threads, error: null };
          } catch (cause) {
            return { server, threads: null, error: errorText(cause) };
          }
        }),
      );
      setState(next);
      setError(null);
    } catch (cause) {
      setError(errorText(cause));
    }
  }, [rpc]);
  const reload = useCoalescedLoader(load, LIST_MIN_GAP_MS);
  const allLive = state !== null && state.length > 0 && state.every((entry) => entry.server.updates === "live");
  usePolling(reload, allLive ? LIST_LIVE_POLL_MS : LIST_POLL_MS);
  usePeersChanges(() => reload());
  return { state, error, reload };
}

// Threads on the Peers provider are ordinary threads here; their model names
// the peer server they run on. One cache serves every row and composer.
interface CachedTarget {
  target: ThreadTarget | null;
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
  // Until the peer has created the thread its id is unknown; look again
  // when the local thread changes.
  const complete = cached.target !== null && cached.target.remoteThreadId !== null;
  return !complete && version > cached.version;
}

/**
 * Where each local Peers thread runs. Pass `version` (the thread's updatedAt)
 * so a thread whose peer thread was not known yet is looked up again.
 */
export function useThreadTargets(
  threads: readonly { id: string; version?: number }[],
): ReadonlyMap<string, ThreadTarget> {
  const rpc = useRpc<typeof rpcContract>();
  const [revision, bump] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    targetListeners.add(bump);
    return () => {
      targetListeners.delete(bump);
    };
  }, []);
  const key = threads.map((thread) => `${thread.id}@${thread.version ?? 0}`).join(",");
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
    rpc
      .call("thread_targets", { threadIds: missing.map(({ id }) => id) })
      .then(({ targets }) => {
        for (const { id, version } of missing) targetCache.set(id, { target: targets[id] ?? null, version });
      })
      .catch(() => undefined)
      .finally(() => {
        for (const { id } of missing) targetLoading.delete(id);
        for (const listener of targetListeners) listener();
      });
  }, [key, rpc]);
  // A fresh map per change, so consumers that compare by identity re-render.
  return useMemo(() => {
    const map = new Map<string, ThreadTarget>();
    for (const [id, cached] of targetCache) if (cached.target !== null) map.set(id, cached.target);
    return map;
  }, [revision, key]);
}

/** Remember a thread opened from a peer's list before its target is read. */
export function rememberMirror(localThreadId: string, target: ThreadTarget): void {
  targetCache.set(localThreadId, { target, version: Number.MAX_SAFE_INTEGER });
  for (const listener of targetListeners) listener();
}
