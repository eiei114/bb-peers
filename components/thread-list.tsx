// The sidebar's thread list with every machine in it: this computer's threads
// and, with the Peers plugin, its peers', newest first, one row each showing
// the project, the machine, and the agent. A peer thread opens as an
// ordinary thread here.
import { memo, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  experimental_ProviderIcon as ProviderIcon,
  experimental_ThreadActionsContextMenu as ThreadActionsContextMenu,
  experimental_ThreadStatusGlyph as ThreadStatusGlyph,
  experimental_useProviders as useProviders,
  experimental_useSidebarThreads as useSidebarThreads,
  experimental_showErrorToast as showErrorToast,
  useBbNavigate,
  useSdk,
  type PluginSidebarThread,
  type PluginSidebarThreadIndicator,
  type PluginThreadListProps,
} from "@get-bb/plugin-sdk/app";
import { Icon } from "@/components/ui/icon";
import {
  PEERS_PROVIDER_ID,
  PERSONAL_PROJECT_ID,
  openPeerThread,
  usePeerThreads,
  useThreadTargets,
  type PeerThread,
} from "@/lib/peers";
import { cn } from "@/lib/utils";

const ROW_HEIGHT = 70;
const OVERSCAN = 8;

interface Row {
  key: string;
  title: string;
  projectName: string;
  machineName: string;
  /** The agent that does the work, on whichever machine. */
  providerId: string | null;
  indicator: PluginSidebarThreadIndicator;
  unread: boolean;
  /** Working threads come first, as in bb's own list. */
  working: boolean;
  /** When the thread last answered or needed the user; newer first. */
  at: number;
  /** Set for a thread that exists here. */
  local: PluginSidebarThread | null;
  /** Set for a peer thread not opened here yet. */
  peer: { serverId: string; serverLabel: string; thread: PeerThread } | null;
}

const WORKING: ReadonlySet<string> = new Set([
  "runtime",
  "working-draft",
  "background-agent",
  "background-command",
  "workflow",
]);

const BUSY: ReadonlySet<string> = new Set(["starting", "active", "stopping"]);

const japanese = typeof navigator !== "undefined" && navigator.language.toLowerCase().startsWith("ja");

const LABELS = japanese
  ? {
      input: "入力待ち",
      working: "作業中",
      error: "エラー",
      now: "今",
      empty: "スレッドはありません",
      opening: "開いています…",
      personal: "個人",
      openFailed: "このスレッドを開けませんでした",
    }
  : {
      input: "Needs input",
      working: "Working",
      error: "Error",
      now: "now",
      empty: "No threads",
      opening: "Opening…",
      personal: "Personal",
      openFailed: "Could not open this thread",
    };

function shortTime(epochMs: number): string {
  if (epochMs <= 0) return "";
  const minutes = Math.floor((Date.now() - epochMs) / 60_000);
  if (minutes < 1) return LABELS.now;
  if (minutes < 60) return japanese ? `${minutes}分` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return japanese ? `${hours}時間` : `${hours}h`;
  const days = Math.floor(hours / 24);
  return japanese ? `${days}日` : `${days}d`;
}

const BADGE_COLORS = [
  "bg-amber-500/15 text-amber-500",
  "bg-sky-500/15 text-sky-500",
  "bg-violet-500/15 text-violet-500",
  "bg-emerald-500/15 text-emerald-500",
  "bg-rose-500/15 text-rose-500",
  "bg-orange-500/15 text-orange-500",
  "bg-teal-500/15 text-teal-500",
  "bg-fuchsia-500/15 text-fuchsia-500",
];

function badgeOf(name: string): { letters: string; color: string } {
  const base = name.split("/").pop() || name;
  const words = base.split(/[-_\s.]+/u).filter(Boolean);
  const letters = (words.length >= 2 ? `${words[0]![0]}${words[1]![0]}` : base.slice(0, 2)).toUpperCase();
  let hash = 0;
  for (const char of name.toLowerCase()) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return { letters: letters || "?", color: BADGE_COLORS[hash % BADGE_COLORS.length]! };
}

function machineIcon(name: string): string {
  return /mac\s*book|laptop|notebook/iu.test(name) ? "Laptop" : "Monitor";
}

function Status({ row, opening }: { row: Row; opening: boolean }) {
  if (opening) return <span className="text-xs text-muted-foreground">{LABELS.opening}</span>;
  const label =
    row.indicator === "waiting-for-input"
      ? LABELS.input
      : row.indicator === "unread-error"
        ? LABELS.error
        : row.working || WORKING.has(row.indicator)
          ? LABELS.working
          : null;
  return (
    <span
      className={cn(
        "flex shrink-0 items-center gap-1 text-xs tabular-nums",
        row.indicator === "waiting-for-input"
          ? "text-sky-500"
          : row.indicator === "unread-error"
            ? "text-destructive"
            : "text-muted-foreground",
      )}
    >
      {row.indicator === "none" ? null : <ThreadStatusGlyph indicator={row.indicator} size="compact" />}
      {label ?? shortTime(row.at)}
    </span>
  );
}

const ThreadRowView = memo(function ThreadRowView({
  row,
  active,
  opening,
  providerName,
  provider,
}: {
  row: Row;
  active: boolean;
  opening: boolean;
  providerName: string | null;
  provider: { id: string } | null;
}) {
  const badge = badgeOf(row.projectName);
  return (
    <div
      className={cn(
        "flex h-full flex-col justify-center gap-0.5 rounded-md px-2 py-1.5",
        active ? "bg-accent text-accent-foreground" : "hover:bg-accent/60",
        opening && "opacity-60",
      )}
    >
      <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
        <span
          className={cn(
            "flex h-4 min-w-5 shrink-0 items-center justify-center rounded px-0.5 text-[9px] font-semibold leading-none",
            badge.color,
          )}
          aria-hidden
        >
          {badge.letters}
        </span>
        <span className="min-w-0 flex-1 truncate">{row.projectName}</span>
        <Status row={row} opening={opening} />
      </div>
      <div className={cn("truncate text-sm", row.unread ? "font-semibold text-foreground" : "font-medium")}>
        {row.title}
      </div>
      <div className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
        <Icon name={machineIcon(row.machineName)} className="size-3 shrink-0" />
        <span className="min-w-0 flex-1 truncate">{row.machineName}</span>
        {provider === null ? null : (
          <span className="flex shrink-0 items-center" title={providerName ?? provider.id}>
            <ProviderIcon
              providerKind="agent"
              provider={provider}
              className="size-3.5"
              aria-label={providerName ?? provider.id}
            />
          </span>
        )}
      </div>
    </div>
  );
});

/** Rows from `start` to `end` are on screen (plus a margin) in `scrollElement`. */
function useVisibleRange(scrollElement: HTMLElement, list: HTMLElement | null, count: number) {
  const [range, setRange] = useState({ start: 0, end: Math.min(count, 40) });
  useLayoutEffect(() => {
    if (list === null) return;
    const update = () => {
      const offset = list.getBoundingClientRect().top - scrollElement.getBoundingClientRect().top + scrollElement.scrollTop;
      const top = scrollElement.scrollTop - offset;
      const start = Math.max(0, Math.floor(top / ROW_HEIGHT) - OVERSCAN);
      const end = Math.min(count, Math.ceil((top + scrollElement.clientHeight) / ROW_HEIGHT) + OVERSCAN);
      setRange((previous) => (previous.start === start && previous.end === end ? previous : { start, end }));
    };
    update();
    scrollElement.addEventListener("scroll", update, { passive: true });
    const observer = new ResizeObserver(update);
    observer.observe(scrollElement);
    return () => {
      scrollElement.removeEventListener("scroll", update);
      observer.disconnect();
    };
  }, [scrollElement, list, count]);
  return range;
}

export function AllMachinesThreadList({ activeThreadId, onNavigate, experimental_scrollElement }: PluginThreadListProps) {
  const sidebar = useSidebarThreads();
  const peers = usePeerThreads();
  const { providers } = useProviders();
  const sdk = useSdk();
  const nav = useBbNavigate();
  const [opening, setOpening] = useState<string | null>(null);
  const [list, setList] = useState<HTMLDivElement | null>(null);

  const localThreads = useMemo(
    () => sidebar.threads.filter((thread) => !thread.isHidden && !thread.isArchived && thread.parentThreadId === null),
    [sidebar.threads],
  );
  const peersThreads = useMemo(
    () =>
      localThreads
        .filter((thread) => thread.providerId === PEERS_PROVIDER_ID)
        .map((thread) => ({ id: thread.id, version: thread.updatedAt })),
    [localThreads],
  );
  const targets = useThreadTargets(peersThreads);

  const rows = useMemo(() => {
    const projectNames = new Map(sidebar.projects.map((project) => [project.id, project.name]));
    const personalName = sidebar.projects.find((project) => project.isPersonal)?.name ?? LABELS.personal;
    const remoteByKey = new Map<string, PeerThread>();
    for (const entry of peers ?? []) {
      for (const thread of entry.threads) remoteByKey.set(`${entry.server.id}|${thread.id}`, thread);
    }
    const opened = new Set<string>();
    const out: Row[] = [];
    for (const thread of localThreads) {
      const base = {
        key: thread.id,
        title: thread.displayTitle,
        projectName: projectNames.get(thread.projectId) ?? (thread.projectId === PERSONAL_PROJECT_ID ? personalName : ""),
        unread: thread.isUnread,
        local: thread,
        peer: null,
      };
      // bb's own list orders by when a thread last answered or needed the
      // user, so reading a thread does not move it.
      const at = Math.max(thread.latestAttentionAt || 0, thread.createdAt);
      const working = BUSY.has(thread.status);
      if (thread.providerId !== PEERS_PROVIDER_ID) {
        out.push({
          ...base,
          machineName: thread.host?.name ?? "",
          providerId: thread.providerId,
          indicator: thread.indicator,
          working,
          at,
        });
        continue;
      }
      // A Peers thread: the work happens on the peer, so show that machine
      // and agent, and the peer's own activity when this side is not following.
      const target = targets.get(thread.id);
      const remoteKey = target?.remoteThreadId ? `${target.serverId}|${target.remoteThreadId}` : null;
      if (remoteKey !== null) opened.add(remoteKey);
      const remote = remoteKey === null ? undefined : remoteByKey.get(remoteKey);
      out.push({
        ...base,
        machineName: remote?.machineName ?? target?.serverLabel ?? "",
        providerId: target?.providerId ?? remote?.providerId ?? null,
        indicator:
          thread.indicator === "none" && remote !== undefined
            ? (remote.indicator as PluginSidebarThreadIndicator)
            : thread.indicator,
        working: working || (remote !== undefined && BUSY.has(remote.status)),
        at: Math.max(at, remote?.activityAt ?? 0),
      });
    }
    for (const entry of peers ?? []) {
      for (const thread of entry.threads) {
        // A peer's own Peers threads follow some other machine's thread, which
        // is listed where it lives.
        if (thread.parentThreadId !== null || thread.providerId === PEERS_PROVIDER_ID) continue;
        if (opened.has(`${entry.server.id}|${thread.id}`)) continue;
        out.push({
          key: `${entry.server.id}|${thread.id}`,
          title: thread.title,
          projectName: thread.projectId === PERSONAL_PROJECT_ID ? personalName : (thread.projectName ?? ""),
          machineName: thread.machineName ?? entry.server.label,
          providerId: thread.providerId,
          indicator: thread.indicator as PluginSidebarThreadIndicator,
          unread: thread.indicator === "unread-success" || thread.indicator === "unread-error",
          working: BUSY.has(thread.status),
          at: thread.activityAt,
          local: null,
          peer: { serverId: entry.server.id, serverLabel: entry.server.label, thread },
        });
      }
    }
    return out.sort((a, b) => (a.working === b.working ? b.at - a.at : a.working ? -1 : 1));
  }, [localThreads, peers, sidebar.projects, targets]);

  const providerById = useMemo(() => new Map(providers.map((provider) => [provider.id, provider])), [providers]);
  const range = useVisibleRange(experimental_scrollElement, list, rows.length);

  const openPeer = async (row: Row) => {
    if (row.peer === null || opening !== null) return;
    const { serverId, serverLabel, thread } = row.peer;
    setOpening(row.key);
    try {
      const threadId = await openPeerThread(sdk, { id: serverId, label: serverLabel }, thread);
      nav.toThread(threadId);
    } catch (cause) {
      showErrorToast({ error: cause, fallbackMessage: LABELS.openFailed });
    } finally {
      setOpening(null);
      onNavigate();
    }
  };

  const unreachable = (peers ?? []).filter((entry) => entry.error !== null);

  return (
    <div className="px-2 pb-3">
      {unreachable.map((entry) => (
        <p key={entry.server.id} className="truncate px-2 py-1 text-xs text-destructive" title={entry.error ?? undefined}>
          {entry.server.label}: {entry.error}
        </p>
      ))}
      {rows.length === 0 && sidebar.status === "ready" ? (
        <p className="px-2 py-2 text-xs text-muted-foreground">{LABELS.empty}</p>
      ) : null}
      <div ref={setList} className="relative" style={{ height: rows.length * ROW_HEIGHT }}>
        {rows.slice(range.start, range.end).map((row, index) => {
          const provider = row.providerId === null ? null : (providerById.get(row.providerId) ?? { id: row.providerId });
          const view = (
            <ThreadRowView
              row={row}
              active={row.local !== null && row.local.id === activeThreadId}
              opening={opening === row.key}
              provider={provider as { id: string } | null}
              providerName={row.providerId === null ? null : (providerById.get(row.providerId)?.displayName ?? null)}
            />
          );
          return (
            <div
              key={row.key}
              className="absolute inset-x-0"
              style={{ top: (range.start + index) * ROW_HEIGHT, height: ROW_HEIGHT - 2 }}
            >
              {row.local !== null ? (
                <ThreadActionsContextMenu thread={row.local}>
                  <a
                    href={row.local.href}
                    onClick={() => onNavigate()}
                    aria-current={row.local.id === activeThreadId ? "page" : undefined}
                    aria-label={row.title}
                    className="block h-full text-inherit no-underline"
                  >
                    {view}
                  </a>
                </ThreadActionsContextMenu>
              ) : (
                <button
                  type="button"
                  onClick={() => void openPeer(row)}
                  disabled={opening !== null}
                  aria-label={row.title}
                  className="block h-full w-full text-left"
                >
                  {view}
                </button>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
