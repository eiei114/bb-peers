// Peers — frontend. A nav panel whose sidebar lists every peer server's
// threads, and pages that show one remote thread (with approvals, questions,
// files and model choice) or start a new one.
import { useCallback, useEffect, useMemo, useReducer, useState } from "react";
import {
  definePluginApp,
  experimental_THREAD_CONTEXT_SEGMENT_GROUPS as CONTEXT_GROUPS,
  experimental_ThreadStatusGlyph as ThreadStatusGlyph,
  experimental_useThread as useThread,
  useBbNavigate,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { PEERS_PROVIDER_ID } from "./bridge/target";
import type { PeerServer, RemoteThread, ThreadTarget, rpcContract } from "./contract";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { NewThreadPage } from "@/components/peers/new-thread-page";
import {
  Notice,
  PANEL_PATH,
  errorText,
  parseRoute,
  relativeTime,
  routePath,
  useCoalescedLoader,
  usePeersChanges,
  usePolling,
  type Route,
} from "@/components/peers/shared";
import { ThreadPage } from "@/components/peers/thread-page";

const LIST_POLL_MS = 30_000;
const LIST_LIVE_POLL_MS = 90_000;
const LIST_MIN_GAP_MS = 1_500;

// ---- Sidebar ----------------------------------------------------------------

interface ServerThreads {
  server: PeerServer;
  threads: RemoteThread[] | null;
  error: string | null;
}

function usePeerThreads() {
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

function ThreadRow({
  thread,
  selected,
  busy,
  onOpen,
  onView,
}: {
  thread: RemoteThread;
  selected: boolean;
  busy: boolean;
  onOpen: () => void;
  onView: () => void;
}) {
  const detail = [thread.projectName, thread.machineName].filter(Boolean).join(" · ");
  return (
    <li className="group relative">
      <button
        type="button"
        onClick={onOpen}
        disabled={busy}
        aria-current={selected ? "page" : undefined}
        title={detail === "" ? thread.title : `${thread.title}
${detail}`}
        className={cn(
          "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm",
          selected ? "bg-accent text-accent-foreground" : "hover:bg-accent/60",
          busy && "opacity-60",
        )}
      >
        <span className="flex size-4 shrink-0 items-center justify-center">
          <ThreadStatusGlyph indicator={thread.indicator} size="compact" />
        </span>
        <span className="min-w-0 flex-1">
          <span
            className={cn(
              "block truncate",
              (thread.indicator === "unread-success" || thread.indicator === "unread-error") && "font-medium",
            )}
          >
            {thread.title}
          </span>
          {detail === "" ? null : <span className="block truncate text-xs text-muted-foreground">{detail}</span>}
        </span>
        <span className="shrink-0 text-xs tabular-nums text-muted-foreground group-hover:invisible">
          {busy ? "Opening…" : relativeTime(thread.updatedAt)}
        </span>
      </button>
      <Button
        variant="ghost"
        size="icon"
        className="absolute right-1 top-1/2 hidden size-6 -translate-y-1/2 text-muted-foreground group-hover:flex"
        aria-label="View in Peers"
        onClick={onView}
      >
        <Icon name="Eye" className="size-3.5" />
      </Button>
    </li>
  );
}

function PeersSidebar({ subPath }: { subPath: string }) {
  const nav = useBbNavigate();
  const rpc = useRpc<typeof rpcContract>();
  const route = parseRoute(subPath);
  const { state, error, reload } = usePeerThreads();
  const [opening, setOpening] = useState<string | null>(null);
  const open = (next: Route) => nav.toPluginPanel(PANEL_PATH, { subPath: routePath(next) });
  // A peer thread opens as an ordinary thread here (created on first open);
  // the agent keeps running on the peer. Without a matching project here it
  // opens in the Peers view instead.
  const openThread = async (serverId: string, threadId: string) => {
    setOpening(threadId);
    try {
      const { threadId: localThreadId } = await rpc.call("thread_mirror", { serverId, threadId });
      nav.toThread(localThreadId);
    } catch {
      open({ kind: "thread", serverId, threadId });
    } finally {
      setOpening(null);
    }
  };
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center justify-between px-3 pb-1 pt-3">
        <button
          type="button"
          onClick={() => open({ kind: "home" })}
          className="text-xs font-medium uppercase tracking-wide text-muted-foreground hover:text-foreground"
        >
          Peers
        </button>
        <Button
          variant="ghost"
          size="icon"
          className="size-6 text-muted-foreground"
          aria-label="Refresh"
          onClick={() => reload()}
        >
          <Icon name="RefreshCw" className="size-3.5" />
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {error !== null ? (
          <Notice tone="error">{error}</Notice>
        ) : state === null ? (
          <Notice>Loading…</Notice>
        ) : state.length === 0 ? (
          <Notice>This machine has not joined another bb server yet. Open Peers for setup steps.</Notice>
        ) : (
          state.map(({ server, threads, error: serverError }) => (
            <section key={server.id} className="mt-2">
              <div className="flex items-center gap-1 px-2 py-1">
                <Icon name="Server" className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate text-sm font-medium" title={server.url}>
                  {server.label}
                </span>
                <span
                  className={cn(
                    "size-1.5 shrink-0 rounded-full",
                    !server.ok ? "bg-destructive" : server.updates === "live" ? "bg-emerald-500" : "bg-muted-foreground/50",
                  )}
                  title={!server.ok ? "Unreachable" : server.updates === "live" ? "Live" : "Checking for changes every few seconds"}
                />
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-6 text-muted-foreground"
                  aria-label={`New thread on ${server.label}`}
                  onClick={() => open({ kind: "new", serverId: server.id })}
                >
                  <Icon name="Plus" className="size-3.5" />
                </Button>
              </div>
              {serverError !== null ? (
                <p className="px-2 text-xs text-destructive">{serverError}</p>
              ) : threads === null ? null : threads.length === 0 ? (
                <p className="px-2 text-xs text-muted-foreground">No threads</p>
              ) : (
                <ul className="space-y-0.5">
                  {threads.map((thread) => (
                    <ThreadRow
                      key={thread.id}
                      thread={thread}
                      busy={opening === thread.id}
                      selected={route.kind === "thread" && route.serverId === server.id && route.threadId === thread.id}
                      onOpen={() => void openThread(server.id, thread.id)}
                      onView={() => open({ kind: "thread", serverId: server.id, threadId: thread.id })}
                    />
                  ))}
                </ul>
              )}
            </section>
          ))
        )}
      </div>
    </div>
  );
}

// ---- Overview -----------------------------------------------------------------

function HomePage() {
  const rpc = useRpc<typeof rpcContract>();
  const [servers, setServers] = useState<PeerServer[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setServers((await rpc.call("servers_list", null)).servers);
      setError(null);
    } catch (cause) {
      setError(errorText(cause));
    }
  }, [rpc]);
  const reload = useCoalescedLoader(load, LIST_MIN_GAP_MS);
  usePolling(reload, LIST_POLL_MS);
  usePeersChanges((change) => {
    if (change.threadId === null) reload();
  });
  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto box-border flex w-full max-w-2xl flex-col gap-4 px-4 py-6 text-sm">
        <h1 className="text-base font-medium">Peers</h1>
        <p className="text-muted-foreground">
          Threads of other bb servers this machine has joined. Click one in the sidebar to open it here as an
          ordinary thread; it keeps running on the other computer. To start a new one, pick the Peers agent in
          the normal composer, or use + next to a server.
        </p>
        {error === null ? null : <Notice tone="error">{error}</Notice>}
        {servers === null ? null : servers.length === 0 ? (
          <Notice>
            No peer servers yet. On the other bb, run <code>bb machine create --provider manual</code> and run the
            printed command on this computer. Do the same in the other direction to see this server's threads from
            there.
          </Notice>
        ) : (
          <ul className="divide-y divide-border rounded-lg border border-border">
            {servers.map((server) => (
              <li key={server.id} className="flex items-center gap-2 px-3 py-2">
                <Icon name="Server" className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{server.label}</span>
                  <span className="block truncate text-xs text-muted-foreground">{server.url}</span>
                </span>
                <span className={cn("shrink-0 text-xs", server.ok ? "text-muted-foreground" : "text-destructive")}>
                  {server.ok ? (server.updates === "live" ? "connected · live" : "connected · auto refresh") : server.error}
                </span>
                {server.ok ? (
                  <Button variant="outline" size="sm" asChild>
                    <a href={server.url} target="_blank" rel="noreferrer">
                      Open
                    </a>
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        <p className="text-xs text-muted-foreground">
          Agents can do the same with <code>bb peers</code>: servers, threads, projects, show, tell, spawn, wait,
          requests, approve, deny, stop.
        </p>
      </div>
    </div>
  );
}

function PeersPage({ subPath }: { subPath: string }) {
  const route = parseRoute(subPath);
  if (route.kind === "thread") return <ThreadPage serverId={route.serverId} threadId={route.threadId} />;
  if (route.kind === "new") return <NewThreadPage serverId={route.serverId} />;
  return <HomePage />;
}

// ---- Where a local Peers thread runs ------------------------------------------

// Threads on the Peers provider are ordinary threads here; their model names
// the peer server they run on. One cache serves every row and composer.
const targetCache = new Map<string, ThreadTarget>();
const targetLoading = new Set<string>();
const targetListeners = new Set<() => void>();

function useThreadTargets(threadIds: readonly string[]): ReadonlyMap<string, ThreadTarget> {
  const rpc = useRpc<typeof rpcContract>();
  const [version, bump] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    targetListeners.add(bump);
    return () => {
      targetListeners.delete(bump);
    };
  }, []);
  const key = threadIds.join(",");
  useEffect(() => {
    const missing = key === "" ? [] : key.split(",").filter((id) => !targetCache.has(id) && !targetLoading.has(id));
    if (missing.length === 0) return;
    for (const id of missing) targetLoading.add(id);
    rpc
      .call("thread_targets", { threadIds: missing })
      .then(({ targets }) => {
        for (const id of missing) {
          const target = targets[id];
          if (target !== null && target !== undefined) targetCache.set(id, target);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        for (const id of missing) targetLoading.delete(id);
        for (const listener of targetListeners) listener();
      });
  }, [key, rpc]);
  // A fresh map per change, so consumers that compare by identity re-render.
  return useMemo(() => new Map(targetCache), [version, key]);
}

function targetText(target: ThreadTarget | undefined): string {
  if (target === undefined) return "Peer";
  return [target.serverLabel, target.providerName ?? target.providerId].filter(Boolean).join(" · ");
}

function MachineLabel({ text, title }: { text: string; title?: string }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1 text-xs text-muted-foreground" title={title ?? text}>
      <Icon name="Monitor" className="size-3 shrink-0" />
      <span className="truncate">{text}</span>
    </span>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "peers",
    title: "Peers",
    icon: "Server",
    path: PANEL_PATH,
    component: PeersPage,
    experimental_sidebar: PeersSidebar,
  });

  // The machine a Peers thread runs on, on its row in the thread list.
  app.slots.experimental_threadRowMetadata<ReadonlyMap<string, ThreadTarget>>({
    id: "peer-machine",
    order: 0,
    useData: ({ threads }) => {
      const ids = useMemo(
        () => threads.filter((thread) => thread.providerId === PEERS_PROVIDER_ID).map((thread) => thread.id),
        [threads],
      );
      return useThreadTargets(ids);
    },
    component: ({ thread, data }) => {
      if (thread.providerId !== PEERS_PROVIDER_ID) return null;
      const target = data.get(thread.id);
      return <MachineLabel text={target?.serverLabel ?? "Peer"} title={`Runs on ${targetText(target)}`} />;
    },
  });

  // ... and above its composer.
  app.slots.experimental_threadContextSegment({
    id: "peer-machine",
    title: "Peer machine",
    group: CONTEXT_GROUPS.thread,
    order: 0,
    useVisible: ({ threadId }) => {
      const state = useThread(threadId);
      return state.status === "ready" && state.thread.providerId === PEERS_PROVIDER_ID;
    },
    summary: ({ threadId }) => {
      const targets = useThreadTargets([threadId]);
      const text = targetText(targets.get(threadId));
      return <MachineLabel text={text} title={`Runs on ${text}`} />;
    },
  });
});
