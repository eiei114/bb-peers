// Peers — frontend. A nav panel whose sidebar lists every peer server's
// threads, and pages that show one remote thread (with approvals, questions,
// files and model choice) or start a new one.
import { useCallback, useState } from "react";
import {
  definePluginApp,
  experimental_ThreadStatusGlyph as ThreadStatusGlyph,
  useBbNavigate,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type { PeerServer, RemoteThread, rpcContract } from "./contract";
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

function ThreadRow({ thread, selected, onOpen }: { thread: RemoteThread; selected: boolean; onOpen: () => void }) {
  const detail = [thread.projectName, thread.machineName].filter(Boolean).join(" · ");
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        aria-current={selected ? "page" : undefined}
        title={detail === "" ? thread.title : `${thread.title}\n${detail}`}
        className={cn(
          "group flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm",
          selected ? "bg-accent text-accent-foreground" : "hover:bg-accent/60",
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
        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{relativeTime(thread.updatedAt)}</span>
      </button>
    </li>
  );
}

function PeersSidebar({ subPath }: { subPath: string }) {
  const nav = useBbNavigate();
  const route = parseRoute(subPath);
  const { state, error, reload } = usePeerThreads();
  const open = (next: Route) => nav.toPluginPanel(PANEL_PATH, { subPath: routePath(next) });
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
                      selected={route.kind === "thread" && route.serverId === server.id && route.threadId === thread.id}
                      onOpen={() => open({ kind: "thread", serverId: server.id, threadId: thread.id })}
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
          Threads of other bb servers this machine has joined. Pick one in the sidebar to read it, answer its
          approvals and questions, and send follow-ups, or use + to start a thread there.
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

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "peers",
    title: "Peers",
    icon: "Server",
    path: PANEL_PATH,
    component: PeersPage,
    experimental_sidebar: PeersSidebar,
  });
});
