// Peers — frontend. A nav panel whose page connects this computer to the bb
// on your other computers and whose sidebar lists their threads; and, on
// threads that run on another computer, which one.
import { useCallback, useMemo, useState } from "react";
import {
  definePluginApp,
  experimental_THREAD_CONTEXT_SEGMENT_GROUPS as CONTEXT_GROUPS,
  experimental_ThreadStatusGlyph as ThreadStatusGlyph,
  experimental_showErrorToast as showErrorToast,
  experimental_useThread as useThread,
  useBbNavigate,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { PEERS_PROVIDER_ID } from "./bridge/target";
import type { PeerServer, RemoteThread, ThreadTarget, rpcContract } from "./contract";
import { ConnectCard, DisconnectFlow } from "@/components/peers/connect";
import { NewThreadHeader, NewThreadOverlay, NewThreadRail } from "@/components/peers/new-thread";
import { usePeerThreads, useThreadTargets } from "@/components/peers/data";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import {
  Notice,
  PANEL_PATH,
  errorText,
  relativeTime,
  t,
  useCoalescedLoader,
  useLanguage,
  usePeersChanges,
  usePolling,
} from "@/components/peers/shared";

const LIST_POLL_MS = 30_000;
const LIST_MIN_GAP_MS = 1_500;

// ---- Sidebar ----------------------------------------------------------------

function ThreadRow({ thread, busy, onOpen }: { thread: RemoteThread; busy: boolean; onOpen: () => void }) {
  const detail = [thread.projectName, thread.machineName].filter(Boolean).join(" · ");
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        disabled={busy}
        title={detail === "" ? thread.title : `${thread.title}\n${detail}`}
        className={cn(
          "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent/60",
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
        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
          {busy ? t("Opening…") : relativeTime(thread.activityAt)}
        </span>
      </button>
    </li>
  );
}

function PeersSidebar() {
  useLanguage();
  const nav = useBbNavigate();
  const rpc = useRpc<typeof rpcContract>();
  const { state, error, reload } = usePeerThreads();
  const [opening, setOpening] = useState<string | null>(null);
  // A peer's thread opens as an ordinary thread here (created on first
  // open); the agent keeps running on the peer.
  const openThread = async (serverId: string, threadId: string) => {
    setOpening(threadId);
    try {
      const { threadId: localThreadId } = await rpc.call("thread_mirror", { serverId, threadId });
      nav.toThread(localThreadId);
    } catch (cause) {
      showErrorToast({ error: cause, fallbackMessage: t("Could not open that thread") });
    } finally {
      setOpening(null);
    }
  };
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center justify-between px-3 pb-1 pt-3">
        <button
          type="button"
          onClick={() => nav.toPluginPanel(PANEL_PATH)}
          className="text-xs font-medium uppercase tracking-wide text-muted-foreground hover:text-foreground"
        >
          Peers
        </button>
        <Button
          variant="ghost"
          size="icon"
          className="size-6 text-muted-foreground"
          aria-label={t("Refresh")}
          onClick={() => reload()}
        >
          <Icon name="ArrowReloadHorizontal" className="size-3.5" />
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {error !== null ? (
          <Notice tone="error">{error}</Notice>
        ) : state === null ? (
          <Notice>{t("Loading…")}</Notice>
        ) : state.length === 0 ? (
          <div className="flex flex-col gap-2 px-1 pt-1">
            <Notice>{t("Not connected to another computer yet.")}</Notice>
            <Button variant="outline" size="sm" onClick={() => nav.toPluginPanel(PANEL_PATH)}>
              {t("Connect a computer")}
            </Button>
          </div>
        ) : (
          state.map(({ server, threads, error: serverError }) => (
            <section key={server.id} className="mt-2">
              <div className="flex items-center gap-1.5 px-2 py-1">
                <Icon name="Laptop" className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate text-sm font-medium" title={server.url}>
                  {server.label}
                </span>
                <span
                  className={cn(
                    "size-1.5 shrink-0 rounded-full",
                    !server.ok ? "bg-destructive" : server.updates === "live" ? "bg-emerald-500" : "bg-muted-foreground/50",
                  )}
                  title={[
                    !server.ok
                      ? t("Unreachable")
                      : server.updates === "live"
                        ? t("Live")
                        : t("Checking for changes every few seconds"),
                    server.ok && server.route !== null ? t("via {route}", { route: server.route }) : null,
                  ]
                    .filter((part) => part !== null)
                    .join(" · ")}
                />
              </div>
              {serverError !== null ? (
                <p className="px-2 text-xs text-destructive">{serverError}</p>
              ) : threads === null ? null : threads.length === 0 ? (
                <p className="px-2 text-xs text-muted-foreground">{t("No threads")}</p>
              ) : (
                <ul className="space-y-0.5">
                  {threads.map((thread) => (
                    <ThreadRow
                      key={thread.id}
                      thread={thread}
                      busy={opening === thread.id}
                      onOpen={() => void openThread(server.id, thread.id)}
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

// ---- The Peers page -------------------------------------------------------------

/** Names for a chosen way the peer no longer lists. */
const ROUTE_KIND_NAMES: Record<NonNullable<PeerServer["use"]>, string> = {
  "local-network": "Local network",
  "private-overlay": "Tailscale",
  relay: "bb connect",
  custom: "Own address",
};

/** Reach a computer by whichever way answers, or only one way (Tailscale, bb connect). */
function RouteChoice({ server, onChanged }: { server: PeerServer; onChanged: () => void }) {
  const rpc = useRpc<typeof rpcContract>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const options =
    server.use !== null && !server.routes.some((route) => route.kind === server.use)
      ? [...server.routes, { kind: server.use, name: ROUTE_KIND_NAMES[server.use] }]
      : server.routes;
  const choose = async (value: string) => {
    const use = value === "" ? null : (options.find((option) => option.kind === value)?.kind ?? null);
    setBusy(true);
    setError(null);
    try {
      await rpc.call("route_use", { serverId: server.id, use });
      onChanged();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 pl-6 text-xs text-muted-foreground">
      <label className="flex items-center gap-2">
        <span>{t("Connect by")}</span>
        <select
          value={server.use ?? ""}
          disabled={busy}
          onChange={(event) => void choose(event.target.value)}
          className="h-7 rounded-md border border-input bg-background px-2 text-xs text-foreground disabled:opacity-50"
        >
          <option value="">{t("Automatic (whichever answers)")}</option>
          {options.map((option) => (
            <option key={option.kind} value={option.kind}>
              {t("{route} only", { route: option.name })}
            </option>
          ))}
        </select>
      </label>
      {error === null ? null : <span className="text-destructive">{error}</span>}
    </div>
  );
}

function PeersPage() {
  useLanguage();
  const rpc = useRpc<typeof rpcContract>();
  const [servers, setServers] = useState<PeerServer[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** The computer whose disconnect is being confirmed or run. */
  const [leaving, setLeaving] = useState<string | null>(null);
  /** The computer just disconnected, until the page is left. */
  const [left, setLeft] = useState<string | null>(null);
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
          {t("Connect this bb to the bb on your other computers. Their threads open here as ordinary threads and keep running on their own computer. To start one, pick the Peers agent in the composer.")}
        </p>
        {error === null ? null : <Notice tone="error">{error}</Notice>}
        {left === null ? null : (
          <Notice>{t("Disconnected from {name}. You can remove this computer from {name}'s Settings → Machines.", { name: left })}</Notice>
        )}
        {servers === null || servers.length === 0 ? null : (
          <section className="flex flex-col gap-2">
            <h2 className="font-medium">{t("Connected computers")}</h2>
            <ul className="divide-y divide-border rounded-lg border border-border">
              {servers.map((server) => (
                <li key={server.id} className="flex flex-col gap-1.5 px-3 py-2">
                  <div className="flex items-center gap-2">
                    <Icon name="Laptop" className="size-4 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium">{server.label}</span>
                      <span className="block truncate text-xs text-muted-foreground">{server.url}</span>
                    </span>
                    <span className={cn("shrink-0 text-xs", server.ok ? "text-muted-foreground" : "text-destructive")}>
                      {server.ok
                        ? server.route === null
                          ? t("connected")
                          : `${t("connected")} · ${t("via {route}", { route: server.route })}`
                        : server.error}
                    </span>
                    {server.ok ? (
                      <Button variant="outline" size="sm" asChild>
                        <a href={server.url} target="_blank" rel="noreferrer">
                          {t("Open")}
                        </a>
                      </Button>
                    ) : null}
                    {leaving === server.id ? null : (
                      <Button variant="ghost" size="sm" onClick={() => setLeaving(server.id)}>
                        {t("Disconnect")}
                      </Button>
                    )}
                  </div>
                  {server.routes.length > 1 || server.use !== null ? <RouteChoice server={server} onChanged={reload} /> : null}
                  {leaving === server.id ? (
                    <div className="mt-1 rounded-md border border-border px-3 py-2">
                      <DisconnectFlow
                        server={server}
                        onClose={() => setLeaving(null)}
                        onDone={(job) => {
                          setLeaving(null);
                          setLeft(job.serverLabel);
                          reload();
                        }}
                      />
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
            <p className="text-xs text-muted-foreground">
              {t("Before removing the Peers plugin, disconnect each computer here. Removing the plugin does not stop the machine services it installed.")}
            </p>
          </section>
        )}
        <ConnectCard highlight={servers !== null && servers.length === 0} />
      </div>
    </div>
  );
}

// ---- Where a local Peers thread runs ------------------------------------------

function targetText(target: ThreadTarget | undefined): string {
  if (target === undefined) return "Peer";
  return [target.serverLabel, target.providerName ?? target.providerId].filter(Boolean).join(" · ");
}

function MachineLabel({ text, title }: { text: string; title?: string }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1 text-xs text-muted-foreground" title={title ?? text}>
      <Icon name="Laptop" className="size-3 shrink-0" />
      <span className="truncate">{text}</span>
    </span>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "peers",
    title: "Peers",
    icon: "peers/peers",
    path: PANEL_PATH,
    component: PeersPage,
    experimental_sidebar: PeersSidebar,
  });

  // The machine a Peers thread runs on, on its row in the thread list.
  app.slots.experimental_threadRowMetadata<ReadonlyMap<string, ThreadTarget>>({
    id: "peer-machine",
    order: 0,
    useData: ({ threads }) => {
      const wanted = useMemo(
        () =>
          threads
            .filter((thread) => thread.providerId === PEERS_PROVIDER_ID)
            .map((thread) => ({ id: thread.id, version: thread.updatedAt })),
        [threads],
      );
      return useThreadTargets(wanted);
    },
    component: function PeerMachineRow({ thread, data }) {
      useLanguage();
      if (thread.providerId !== PEERS_PROVIDER_ID) return null;
      const target = data.get(thread.id);
      return <MachineLabel text={target?.serverLabel ?? "Peer"} title={t("Runs on {name}", { name: targetText(target) })} />;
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
    summary: function PeerMachineSummary({ threadId }) {
      useLanguage();
      const wanted = useMemo(() => [{ id: threadId }], [threadId]);
      const targets = useThreadTargets(wanted);
      const text = targetText(targets.get(threadId));
      return <MachineLabel text={text} title={t("Runs on {name}", { name: text })} />;
    },
  });

  // New thread, as in T3 Code: the sidebar's New thread button first asks for
  // a project on any machine ("New thread in…"). bb's Rail otherwise; choose
  // it in Settings → Appearance → Navigation.
  app.slots.experimental_sidebarNavigation({
    id: "rail",
    title: "Rail (New thread in…)",
    description: "bb's Rail, with New thread choosing a project on any machine first",
    placement: "rail",
    component: NewThreadRail,
    headerComponent: NewThreadHeader,
  });
  app.slots.experimental_appOverlay({ id: "new-thread", component: NewThreadOverlay });
});
