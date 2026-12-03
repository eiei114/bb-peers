// The sidebar's thread list with every machine in it: this computer's threads
// and, with the Peers plugin, its peers'. Each row shows the project, the
// title, the machine and the agent. The list has sections: the threads that
// want you at the top, newest first; the ones working below; then the ones
// snoozed and settled (archived), folded. A peer thread opens as an ordinary
// thread here.
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  experimental_ProviderIcon as ProviderIcon,
  experimental_ThreadActionsContextMenu as ThreadActionsContextMenu,
  experimental_ThreadStatusGlyph as ThreadStatusGlyph,
  experimental_useProviders as useProviders,
  experimental_useSidebarThreads as useSidebarThreads,
  experimental_showErrorToast as showErrorToast,
  useBbNavigate,
  useRealtime,
  useRpc,
  useSdk,
  type PluginSidebarThread,
  type PluginSidebarThreadIndicator,
  type PluginThreadListProps,
} from "@get-bb/plugin-sdk/app";
import type { Snooze, rpcContract } from "@/contract";
import { Icon } from "@/components/ui/icon";
import {
  PEERS_PROVIDER_ID,
  PERSONAL_PROJECT_ID,
  openPeerThread,
  setPeerArchived,
  usePeerThreads,
  useThreadTargets,
  type PeerThread,
} from "@/lib/peers";
import { SNOOZES_CHANGED } from "@/lib/signal";
import { cn } from "@/lib/utils";

const ROW_HEIGHT = 70;
const HEADER_HEIGHT = 30;
const MORE_HEIGHT = 32;
const OVERSCAN_PX = 600;
/** How long a settle or snooze shows before bb's data confirms it. */
const PENDING_MS = 15_000;
const LIFECYCLES = ["active", "archived"] as const;
const COLLAPSED_KEY = "peers-line:collapsed";

type Section = "main" | "work" | "snoozed" | "settled";
type FoldSection = Exclude<Section, "main">;

interface PeerRef {
  serverId: string;
  threadId: string;
}

interface Row {
  key: string;
  title: string;
  projectName: string;
  machineName: string;
  /** The agent that does the work, on whichever machine. */
  providerId: string | null;
  indicator: PluginSidebarThreadIndicator;
  unread: boolean;
  working: boolean;
  /** When the thread last answered or needed the user. */
  at: number;
  /** Set for a thread that exists here. */
  local: PluginSidebarThread | null;
  /** Set for a peer thread not opened here yet. */
  peer: { serverId: string; serverLabel: string; thread: PeerThread } | null;
  /** What settling (archiving) acts on: the thread here, the one on the peer, or both. */
  target: { localThreadId: string | null; peer: PeerRef | null };
  archived: boolean;
  /** When it was settled, for the settled section's order. */
  settledAt: number;
  section: Section;
  /** While snoozed: when it comes back. */
  snoozeUntil: number | null;
  /** When a snooze brought it back. */
  wokeAt: number | null;
}

type Item =
  | { kind: "row"; row: Row }
  | { kind: "header"; section: FoldSection; count: number; more: boolean }
  | { kind: "more" };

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
      work: "作業中",
      snoozed: "スヌーズ中",
      settled: "対応済み",
      settle: "対応済みにする",
      unsettle: "戻す",
      snooze: "スヌーズ",
      unsnooze: "スヌーズを解除",
      inHour: "1時間後",
      tomorrow: "明日 9:00",
      nextWeek: "来週月曜 9:00",
      tomorrowAt: "明日",
      woke: "スヌーズ明け",
      more: "さらに表示",
      actionFailed: "スレッドを更新できませんでした",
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
      work: "Working",
      snoozed: "Snoozed",
      settled: "Settled",
      settle: "Settle",
      unsettle: "Unsettle",
      snooze: "Snooze",
      unsnooze: "Unsnooze",
      inHour: "In 1 hour",
      tomorrow: "Tomorrow 9:00",
      nextWeek: "Next Monday 9:00",
      tomorrowAt: "Tomorrow",
      woke: "Woke",
      more: "Show more",
      actionFailed: "Could not update this thread",
    };

const SECTION_LABELS: Record<FoldSection, string> = {
  work: LABELS.work,
  snoozed: LABELS.snoozed,
  settled: LABELS.settled,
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

/** When a snoozed thread comes back: "14:30", "Tomorrow 9:00", "Mon 9:00", "12/8 9:00". */
function wakeText(until: number): string {
  const date = new Date(until);
  const now = new Date();
  const time = date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  if (date.toDateString() === now.toDateString()) return time;
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  if (date.toDateString() === tomorrow.toDateString()) return `${LABELS.tomorrowAt} ${time}`;
  if (until - now.getTime() < 6 * 24 * 60 * 60_000) {
    return `${date.toLocaleDateString(undefined, { weekday: "short" })} ${time}`;
  }
  return `${date.toLocaleDateString(undefined, { month: "numeric", day: "numeric" })} ${time}`;
}

function snoozeTimes(): { label: string; until: number }[] {
  const now = new Date();
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  tomorrow.setHours(9, 0, 0, 0);
  const monday = new Date(now);
  monday.setDate(now.getDate() + (((1 - now.getDay() + 7) % 7) || 7));
  monday.setHours(9, 0, 0, 0);
  return [
    { label: LABELS.inHour, until: now.getTime() + 60 * 60_000 },
    { label: LABELS.tomorrow, until: tomorrow.getTime() },
    { label: LABELS.nextWeek, until: monday.getTime() },
  ];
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

/**
 * Where a thread belongs. Threads that need you always stay at the top and
 * running ones in Working, even when settled: neither can be put away.
 */
function sectionOf(row: Pick<Row, "indicator" | "working" | "archived" | "snoozeUntil">): Section {
  if (row.indicator === "waiting-for-input") return "main";
  if (row.working || WORKING.has(row.indicator)) return "work";
  if (row.archived) return row.snoozeUntil !== null ? "snoozed" : "settled";
  return "main";
}

function readCollapsed(): Record<FoldSection, boolean> {
  const fallback = { work: false, snoozed: true, settled: true };
  try {
    const raw = window.localStorage.getItem(COLLAPSED_KEY);
    return raw === null ? fallback : { ...fallback, ...(JSON.parse(raw) as Partial<Record<FoldSection, boolean>>) };
  } catch {
    return fallback;
  }
}

function writeCollapsed(value: Record<FoldSection, boolean>): void {
  try {
    window.localStorage.setItem(COLLAPSED_KEY, JSON.stringify(value));
  } catch {
    // a remembered fold is a convenience
  }
}

function Status({ row, opening }: { row: Row; opening: boolean }) {
  if (opening) return <span className="text-xs text-muted-foreground">{LABELS.opening}</span>;
  if (row.section === "snoozed" && row.snoozeUntil !== null) {
    return (
      <span className="flex shrink-0 items-center gap-1 text-xs tabular-nums text-muted-foreground">
        <Icon name="AlarmClock" className="size-3" />
        {wakeText(row.snoozeUntil)}
      </span>
    );
  }
  const woke = row.section === "main" && row.wokeAt !== null && row.at <= row.wokeAt;
  const label =
    row.indicator === "waiting-for-input"
      ? LABELS.input
      : row.indicator === "unread-error"
        ? LABELS.error
        : row.working || WORKING.has(row.indicator)
          ? LABELS.working
          : woke
            ? LABELS.woke
            : null;
  return (
    <span
      className={cn(
        "flex shrink-0 items-center gap-1 text-xs tabular-nums",
        row.indicator === "waiting-for-input"
          ? "text-sky-500"
          : row.indicator === "unread-error"
            ? "text-destructive"
            : woke
              ? "text-amber-500"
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
  const folded = row.section === "settled" || row.section === "snoozed";
  return (
    <div
      className={cn(
        "flex h-full flex-col justify-center gap-0.5 rounded-md px-2 py-1.5",
        active ? "bg-accent text-accent-foreground" : "group-hover:bg-accent/60",
        opening && "opacity-60",
        folded && !active && "opacity-70 group-hover:opacity-100",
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

function ActionButton({
  icon,
  label,
  showLabel = false,
  onClick,
}: {
  icon: string;
  label: string;
  /** Show the label next to the icon, not only as a tooltip. */
  showLabel?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onClick();
      }}
      className={cn(
        "flex h-6 items-center justify-center gap-1 rounded text-muted-foreground hover:bg-accent hover:text-foreground",
        showLabel ? "px-1.5 text-xs" : "w-6",
      )}
    >
      <Icon name={icon} className="size-3.5 shrink-0" />
      {showLabel ? <span className="whitespace-nowrap">{label}</span> : null}
    </button>
  );
}

/** Settle / snooze on hover, over the row's time. */
function RowActions({
  row,
  menuOpen,
  onMenu,
  onSettle,
  onSnooze,
}: {
  row: Row;
  menuOpen: boolean;
  onMenu: (open: boolean) => void;
  onSettle: (settled: boolean) => void;
  onSnooze: (until: number | null) => void;
}) {
  // Threads that need you or are working cannot be put away.
  if (row.section === "work" || row.indicator === "waiting-for-input") return null;
  return (
    <div
      data-row-actions
      className={cn(
        "absolute right-1.5 top-1 z-10 flex items-center gap-0.5 rounded-md border border-border bg-popover px-0.5 shadow-sm transition-opacity",
        menuOpen ? "opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100",
      )}
    >
      {row.section === "main" ? (
        <>
          <ActionButton icon="Check" label={LABELS.settle} showLabel onClick={() => onSettle(true)} />
          <ActionButton icon="AlarmClock" label={LABELS.snooze} onClick={() => onMenu(!menuOpen)} />
        </>
      ) : row.section === "snoozed" ? (
        <ActionButton icon="AlarmClockOff" label={LABELS.unsnooze} showLabel onClick={() => onSnooze(null)} />
      ) : (
        <ActionButton icon="Undo2" label={LABELS.unsettle} showLabel onClick={() => onSettle(false)} />
      )}
      {menuOpen ? (
        <div className="absolute right-0 top-7 z-20 w-40 rounded-md border border-border bg-popover p-1 text-sm shadow-md">
          {snoozeTimes().map((choice) => (
            <button
              key={choice.label}
              type="button"
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                onMenu(false);
                onSnooze(choice.until);
              }}
              className="block w-full rounded px-2 py-1 text-left hover:bg-accent"
            >
              {choice.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function SectionHeader({
  section,
  count,
  more,
  collapsed,
  onToggle,
}: {
  section: FoldSection;
  count: number;
  more: boolean;
  collapsed: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={!collapsed}
      className="flex h-full w-full items-center gap-1 px-2 text-xs font-medium text-muted-foreground hover:text-foreground"
    >
      <Icon name={collapsed ? "ChevronRight" : "ChevronDown"} className="size-3.5" />
      <span>{SECTION_LABELS[section]}</span>
      <span className="tabular-nums">
        {count}
        {more ? "+" : ""}
      </span>
    </button>
  );
}

/** The part of the list (in px from its top) that is on screen, with a margin. */
function useViewport(scrollElement: HTMLElement, list: HTMLElement | null) {
  const [view, setView] = useState({ top: 0, bottom: 2_000 });
  useLayoutEffect(() => {
    if (list === null) return;
    const update = () => {
      const offset = list.getBoundingClientRect().top - scrollElement.getBoundingClientRect().top + scrollElement.scrollTop;
      const top = scrollElement.scrollTop - offset;
      const step = 200;
      const next = {
        top: Math.floor((top - OVERSCAN_PX) / step) * step,
        bottom: Math.ceil((top + scrollElement.clientHeight + OVERSCAN_PX) / step) * step,
      };
      setView((previous) => (previous.top === next.top && previous.bottom === next.bottom ? previous : next));
    };
    update();
    scrollElement.addEventListener("scroll", update, { passive: true });
    const observer = new ResizeObserver(update);
    observer.observe(scrollElement);
    return () => {
      scrollElement.removeEventListener("scroll", update);
      observer.disconnect();
    };
  }, [scrollElement, list]);
  return view;
}

function useSnoozes() {
  const rpc = useRpc<typeof rpcContract>();
  const [snoozes, setSnoozes] = useState<ReadonlyMap<string, Snooze>>(new Map());
  const reload = useCallback(() => {
    rpc.call("snoozes_list", null).then(
      ({ snoozes: list }) => setSnoozes(new Map(list.map((snooze) => [snooze.key, snooze]))),
      () => undefined,
    );
  }, [rpc]);
  useEffect(() => reload(), [reload]);
  useRealtime(SNOOZES_CHANGED, () => reload());
  return { snoozes, reload };
}

interface Pending {
  archived: boolean;
  snoozeUntil: number | null;
  /** Which action set it, so an older action's timeout leaves a newer one alone. */
  id: number;
}

export function PeersLineThreadList({ activeThreadId, onNavigate, experimental_scrollElement }: PluginThreadListProps) {
  const sidebar = useSidebarThreads({ experimental_lifecycles: LIFECYCLES });
  const { state: peers, refresh: refreshPeers } = usePeerThreads();
  const { snoozes, reload: reloadSnoozes } = useSnoozes();
  const { providers } = useProviders();
  const sdk = useSdk();
  const rpc = useRpc<typeof rpcContract>();
  const nav = useBbNavigate();
  const [opening, setOpening] = useState<string | null>(null);
  const [list, setList] = useState<HTMLDivElement | null>(null);
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [pending, setPending] = useState<ReadonlyMap<string, Pending>>(new Map());
  const actionId = useRef(0);

  const localThreads = useMemo(
    () => sidebar.threads.filter((thread) => !thread.isHidden && thread.parentThreadId === null),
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
    // Each peer thread, and whether it is settled there.
    const remoteByKey = new Map<string, { thread: PeerThread; archived: boolean }>();
    for (const entry of peers ?? []) {
      for (const thread of entry.archived) remoteByKey.set(`${entry.server.id}|${thread.id}`, { thread, archived: true });
      for (const thread of entry.threads) remoteByKey.set(`${entry.server.id}|${thread.id}`, { thread, archived: false });
    }
    const finish = (row: Omit<Row, "section" | "snoozeUntil" | "wokeAt">): Row => {
      const snooze = snoozes.get(row.key);
      const hold = pending.get(row.key);
      const archived = hold?.archived ?? row.archived;
      const snoozeUntil =
        hold !== undefined ? hold.snoozeUntil : snooze !== undefined && snooze.wokeAt === null ? snooze.until : null;
      const sorted = { ...row, archived, snoozeUntil };
      return { ...sorted, section: sectionOf(sorted), wokeAt: snooze?.wokeAt ?? null };
    };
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
        out.push(
          finish({
            ...base,
            machineName: thread.host?.name ?? "",
            providerId: thread.providerId,
            indicator: thread.indicator,
            working,
            at,
            target: { localThreadId: thread.id, peer: null },
            archived: thread.isArchived,
            settledAt: thread.archivedAt ?? at,
          }),
        );
        continue;
      }
      // A Peers thread: the work happens on the peer, so show that machine
      // and agent, and whether it is settled there.
      const target = targets.get(thread.id);
      const peerRef = target?.remoteThreadId ? { serverId: target.serverId, threadId: target.remoteThreadId } : null;
      const remoteKey = peerRef === null ? null : `${peerRef.serverId}|${peerRef.threadId}`;
      if (remoteKey !== null) opened.add(remoteKey);
      const remote = remoteKey === null ? undefined : remoteByKey.get(remoteKey);
      out.push(
        finish({
          ...base,
          machineName: remote?.thread.machineName ?? target?.serverLabel ?? "",
          providerId: target?.providerId ?? remote?.thread.providerId ?? null,
          indicator:
            thread.indicator === "none" && remote !== undefined
              ? (remote.thread.indicator as PluginSidebarThreadIndicator)
              : thread.indicator,
          working: working || (remote !== undefined && BUSY.has(remote.thread.status)),
          at: Math.max(at, remote?.thread.activityAt ?? 0),
          target: { localThreadId: thread.id, peer: peerRef },
          archived: remote?.archived ?? thread.isArchived,
          settledAt: remote?.thread.archivedAt ?? thread.archivedAt ?? at,
        }),
      );
    }
    for (const [key, { thread, archived }] of remoteByKey) {
      // A peer's own Peers threads follow some other machine's thread, which
      // is listed where it lives.
      if (thread.parentThreadId !== null || thread.providerId === PEERS_PROVIDER_ID) continue;
      if (opened.has(key)) continue;
      const serverId = key.slice(0, key.indexOf("|"));
      const server = (peers ?? []).find((entry) => entry.server.id === serverId)?.server;
      out.push(
        finish({
          key,
          title: thread.title,
          projectName: thread.projectId === PERSONAL_PROJECT_ID ? personalName : (thread.projectName ?? ""),
          machineName: thread.machineName ?? server?.label ?? "",
          providerId: thread.providerId,
          indicator: thread.indicator as PluginSidebarThreadIndicator,
          unread: thread.indicator === "unread-success" || thread.indicator === "unread-error",
          working: BUSY.has(thread.status),
          at: thread.activityAt,
          local: null,
          peer: { serverId, serverLabel: server?.label ?? serverId, thread },
          target: { localThreadId: null, peer: { serverId, threadId: thread.id } },
          archived,
          settledAt: thread.archivedAt ?? thread.activityAt,
        }),
      );
    }
    return out;
  }, [localThreads, peers, sidebar.projects, targets, snoozes, pending]);

  // A thread opened here from a peer follows the peer's settled state, so
  // bb's own lists agree with it. Each change is made once.
  const synced = useRef(new Set<string>());
  useEffect(() => {
    for (const row of rows) {
      const local = row.local;
      if (local === null || row.target.peer === null || pending.has(row.key)) continue;
      if (local.isArchived === row.archived) continue;
      const mark = `${local.id}:${row.archived}`;
      if (synced.current.has(mark)) continue;
      synced.current.add(mark);
      void (row.archived ? sdk.threads.archive({ threadId: local.id }) : sdk.threads.unarchive({ threadId: local.id })).catch(
        () => undefined,
      );
    }
  }, [rows, pending, sdk]);

  const items = useMemo(() => {
    const by: Record<Section, Row[]> = { main: [], work: [], snoozed: [], settled: [] };
    for (const row of rows) by[row.section].push(row);
    by.main.sort((a, b) => Math.max(b.at, b.wokeAt ?? 0) - Math.max(a.at, a.wokeAt ?? 0));
    by.work.sort((a, b) => b.at - a.at);
    by.snoozed.sort((a, b) => (a.snoozeUntil ?? 0) - (b.snoozeUntil ?? 0));
    by.settled.sort((a, b) => b.settledAt - a.settledAt);
    const archivedMore = sidebar.experimental_archived?.hasNextPage === true;
    const out: Item[] = by.main.map((row) => ({ kind: "row", row }));
    for (const section of ["work", "snoozed", "settled"] as const) {
      const more = section === "settled" && archivedMore;
      if (by[section].length === 0 && !more) continue;
      out.push({ kind: "header", section, count: by[section].length, more });
      if (collapsed[section]) continue;
      for (const row of by[section]) out.push({ kind: "row", row });
      if (more) out.push({ kind: "more" });
    }
    return out;
  }, [rows, collapsed, sidebar.experimental_archived?.hasNextPage]);

  const layout = useMemo(() => {
    let top = 0;
    return items.map((item) => {
      const height = item.kind === "row" ? ROW_HEIGHT : item.kind === "header" ? HEADER_HEIGHT : MORE_HEIGHT;
      const entry = { item, top, height };
      top += height;
      return entry;
    });
  }, [items]);
  const totalHeight = layout.length === 0 ? 0 : layout[layout.length - 1]!.top + layout[layout.length - 1]!.height;
  const view = useViewport(experimental_scrollElement, list);
  const visible = layout.filter((entry) => entry.top + entry.height >= view.top && entry.top <= view.bottom);

  const providerById = useMemo(() => new Map(providers.map((provider) => [provider.id, provider])), [providers]);

  // Close the snooze menu on a click elsewhere or Escape.
  useEffect(() => {
    if (menuFor === null) return;
    const onPointer = (event: PointerEvent) => {
      if (!(event.target instanceof Element) || event.target.closest("[data-row-actions]") === null) setMenuFor(null);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuFor(null);
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuFor]);

  const toggle = (section: FoldSection) =>
    setCollapsed((current) => {
      const next = { ...current, [section]: !current[section] };
      writeCollapsed(next);
      return next;
    });

  const hold = (key: string, value: Pending | null, onlyId?: number) =>
    setPending((current) => {
      if (onlyId !== undefined && current.get(key)?.id !== onlyId) return current;
      const next = new Map(current);
      if (value === null) next.delete(key);
      else next.set(key, value);
      return next;
    });

  /** Settle (archive) or unsettle a thread where it lives, and here when it was opened here. */
  const setArchived = async (row: Row, archived: boolean, snoozeUntil: number | null | undefined) => {
    actionId.current += 1;
    const id = actionId.current;
    hold(row.key, { archived, snoozeUntil: snoozeUntil ?? null, id });
    setTimeout(() => hold(row.key, null, id), PENDING_MS);
    try {
      if (snoozeUntil !== undefined) {
        if (snoozeUntil === null) await rpc.call("snooze_clear", { key: row.key });
        else await rpc.call("snooze_set", { key: row.key, until: snoozeUntil, target: row.target });
      } else if (!archived && snoozes.has(row.key)) {
        await rpc.call("snooze_clear", { key: row.key });
      }
      const { localThreadId, peer } = row.target;
      await Promise.all([
        localThreadId === null
          ? null
          : archived
            ? sdk.threads.archive({ threadId: localThreadId })
            : sdk.threads.unarchive({ threadId: localThreadId }),
        peer === null ? null : setPeerArchived(sdk, peer, archived),
      ]);
      if (localThreadId !== null) synced.current.add(`${localThreadId}:${archived}`);
    } catch (cause) {
      hold(row.key, null, id);
      if (snoozeUntil !== undefined && snoozeUntil !== null) {
        await rpc.call("snooze_clear", { key: row.key }).catch(() => undefined);
      }
      showErrorToast({ error: cause, fallbackMessage: LABELS.actionFailed });
    } finally {
      refreshPeers();
      reloadSnoozes();
    }
  };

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
      <div ref={setList} className="relative" style={{ height: totalHeight }}>
        {visible.map(({ item, top, height }) => {
          if (item.kind === "header") {
            return (
              <div key={`header:${item.section}`} className="absolute inset-x-0" style={{ top, height }}>
                <SectionHeader
                  section={item.section}
                  count={item.count}
                  more={item.more}
                  collapsed={collapsed[item.section]}
                  onToggle={() => toggle(item.section)}
                />
              </div>
            );
          }
          if (item.kind === "more") {
            const archivedPages = sidebar.experimental_archived;
            return (
              <div key="more" className="absolute inset-x-0 px-2" style={{ top, height }}>
                <button
                  type="button"
                  disabled={archivedPages?.isFetchingNextPage === true}
                  onClick={() => void archivedPages?.fetchNextPage()}
                  className="h-full text-xs text-muted-foreground hover:text-foreground disabled:opacity-50"
                >
                  {LABELS.more}
                </button>
              </div>
            );
          }
          const { row } = item;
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
            <div key={row.key} className="group absolute inset-x-0" style={{ top, height: height - 2 }}>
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
              <RowActions
                row={row}
                menuOpen={menuFor === row.key}
                onMenu={(open) => setMenuFor(open ? row.key : null)}
                onSettle={(settled) => void setArchived(row, settled, undefined)}
                onSnooze={(until) => void setArchived(row, until !== null, until)}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}
