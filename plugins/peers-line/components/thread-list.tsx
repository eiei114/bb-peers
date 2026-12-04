// The sidebar's thread list with every machine in it: this computer's threads
// and, with the Peers plugin, its peers'. Each row shows the project, the
// title, the machine and the agent. The list has sections: pinned threads
// first, until unpinned; then the threads that want you, newest first; the
// ones working below; then the ones snoozed and settled (archived), folded. A
// peer thread opens as an ordinary thread here.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  experimental_ProviderIcon as ProviderIcon,
  experimental_ThreadActionsContextMenu as ThreadActionsContextMenu,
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
import type { Hold, Snooze, rpcContract } from "@/contract";
import { Glyph, type GlyphName } from "@/components/ui/glyphs";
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
import { LABELS, fill, language, relativeIn, useLanguage } from "@/lib/i18n";
import type { Messages } from "@/lib/messages/en";
import { cn } from "@/lib/utils";

/**
 * A row's height until one is measured. Rows are measured because bb sets
 * bigger text on phones; a fixed height let them overlap there.
 */
const ROW_HEIGHT = 70;
/** The space between rows. */
const ROW_GAP = 2;
const HEADER_HEIGHT = 32;
const MORE_HEIGHT = 32;
const OVERSCAN_PX = 600;
/** How long a settle or snooze shows before bb's data confirms it. */
const PENDING_MS = 15_000;
const LIFECYCLES = ["active", "archived"] as const;
const COLLAPSED_KEY = "peers-line:collapsed";
/** A snooze with no wake time: the latest time a Date can hold. */
const INDEFINITE = 8_640_000_000_000_000;

type Section = "pinned" | "main" | "work" | "snoozed" | "settled";
type FoldSection = Exclude<Section, "pinned" | "main">;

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
  /** Pinned here: always at the top, and never settled or snoozed. */
  pinned: boolean;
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

/** A compact age or wait: "5m", "3h", "2d" in the current language. */
function compact(minutes: number, round: (value: number) => number): string {
  if (minutes < 60) return fill(LABELS.minutes, { n: minutes });
  if (minutes < 24 * 60) return fill(LABELS.hours, { n: round(minutes / 60) });
  return fill(LABELS.days, { n: round(minutes / (24 * 60)) });
}

function shortTime(epochMs: number): string {
  if (epochMs <= 0) return "";
  const minutes = Math.floor((Date.now() - epochMs) / 60_000);
  return minutes < 1 ? LABELS.now : compact(minutes, Math.floor);
}

function clockText(date: Date): string {
  return date.toLocaleTimeString(language(), { hour: "numeric", minute: "2-digit" });
}

function weekdayText(date: Date): string {
  return date.toLocaleDateString(language(), { weekday: "short" });
}

/** When a snoozed thread comes back: "14:30", "Tomorrow 9:00", "Mon 9:00", "12/8 9:00". */
function wakeText(until: number): string {
  if (until >= INDEFINITE) return LABELS.noWake;
  const date = new Date(until);
  const now = new Date();
  const time = clockText(date);
  if (date.toDateString() === now.toDateString()) return time;
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  if (date.toDateString() === tomorrow.toDateString()) return `${LABELS.tomorrow} ${time}`;
  if (until - now.getTime() < 6 * 24 * 60 * 60_000) return `${weekdayText(date)} ${time}`;
  return `${date.toLocaleDateString(language(), { month: "numeric", day: "numeric" })} ${time}`;
}

/** How long until a snoozed thread wakes: "45m", "3h", "2d", or "∞". */
function wakeIn(until: number): string {
  if (until >= INDEFINITE) return "∞";
  if (until <= Date.now()) return LABELS.now;
  return compact(Math.max(1, Math.floor(until / 60_000) - Math.floor(Date.now() / 60_000)), Math.ceil);
}

/** "In 1 hour", "In 90 minutes", "In 2 days": the largest unit that divides evenly. */
function durationText(minutes: number): string {
  if (minutes % (24 * 60) === 0) return relativeIn(minutes / (24 * 60), "day");
  if (minutes % 60 === 0) return relativeIn(minutes / 60, "hour");
  return relativeIn(minutes, "minute");
}

type SnoozeChoice =
  | { kind: "after"; minutes: number }
  | { kind: "at"; day: "today" | "tomorrow" | "monday"; hour: number; minute: number };

const SNOOZE_CHOICES: readonly SnoozeChoice[] = [
  { kind: "after", minutes: 60 },
  { kind: "after", minutes: 180 },
  { kind: "at", day: "today", hour: 18, minute: 0 },
  { kind: "at", day: "tomorrow", hour: 9, minute: 0 },
  { kind: "at", day: "monday", hour: 9, minute: 0 },
];

interface SnoozePreset {
  key: string;
  label: string;
  /** The wake time, shown on the right. */
  detail: string;
  /** For a duration, counted from the click; otherwise the wake time. */
  wake: () => number;
}

/** The snooze menu: soonest first, one row per wake minute, then "Indefinitely". */
function snoozePresets(): SnoozePreset[] {
  const now = new Date();
  const out: (SnoozePreset & { at: number })[] = [];
  for (const choice of SNOOZE_CHOICES) {
    if (choice.kind === "after") {
      const at = now.getTime() + choice.minutes * 60_000;
      const date = new Date(at);
      out.push({
        key: `after:${choice.minutes}`,
        label: durationText(choice.minutes),
        detail: date.toDateString() === now.toDateString() ? clockText(date) : `${weekdayText(date)} ${clockText(date)}`,
        wake: () => Date.now() + choice.minutes * 60_000,
        at,
      });
      continue;
    }
    const days =
      choice.day === "today" ? 0 : choice.day === "tomorrow" ? 1 : (1 - now.getDay() + 7) % 7 || 7;
    const date = new Date(now);
    date.setDate(now.getDate() + days);
    date.setHours(choice.hour, choice.minute, 0, 0);
    const at = date.getTime();
    // A time today that has passed is left out until tomorrow.
    if (at <= now.getTime()) continue;
    const label =
      days === 0
        ? choice.hour < 12
          ? LABELS.thisMorning
          : choice.hour < 17
            ? LABELS.thisAfternoon
            : LABELS.thisEvening
        : days === 1
          ? LABELS.tomorrow
          : LABELS.nextWeek;
    // "Next week" does not name the day, so its time does.
    const namesDay = !(days > 1 && choice.day === "monday");
    out.push({
      key: `at:${choice.day}`,
      label,
      detail: namesDay ? clockText(date) : `${weekdayText(date)} ${clockText(date)}`,
      wake: () => at,
      at,
    });
  }
  const seen = new Set<number>();
  return [
    ...out
      .sort((a, b) => a.at - b.at)
      .filter((preset) => {
        const minute = Math.floor(preset.at / 60_000);
        if (seen.has(minute)) return false;
        seen.add(minute);
        return true;
      }),
    { key: "indefinite", label: LABELS.indefinitely, detail: "", wake: () => INDEFINITE },
  ];
}

/** "YYYY-MM-DDTHH:mm" in local time, for a datetime-local input. */
function localInputValue(epochMs: number): string {
  const date = new Date(epochMs);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

type StatusKind = "input" | "working" | "waiting" | "failed" | "woke" | "done";

const STATUS: Record<StatusKind, { label: keyof Messages; glyph: GlyphName; className: string }> = {
  input: { label: "input", glyph: "message-circle-question", className: "text-indigo-500" },
  working: { label: "working", glyph: "circle-dashed", className: "text-sky-500" },
  waiting: { label: "waiting", glyph: "circle-dot-dashed", className: "text-muted-foreground" },
  failed: { label: "failed", glyph: "circle-alert", className: "text-red-500" },
  woke: { label: "woke", glyph: "alarm-clock", className: "text-amber-500" },
  done: { label: "done", glyph: "circle-check", className: "text-emerald-500" },
};

/** The status that takes the time's place, most urgent first. */
function statusOf(row: Row): StatusKind | null {
  if (row.indicator === "waiting-for-input") return "input";
  if (row.working || WORKING.has(row.indicator)) return "working";
  if (row.indicator === "queued-waiting") return "waiting";
  if (row.indicator === "unread-error" || row.indicator === "queued-failed") return "failed";
  if (row.section === "main" && row.wokeAt !== null && row.at <= row.wokeAt) return "woke";
  if (row.indicator === "unread-success") return "done";
  return null;
}

/** Quiet rows (read, or only working) step back so the ones that want you stand out. */
function recedes(row: Row, status: StatusKind | null, active: boolean): boolean {
  if (active) return false;
  if (status === "input" || status === "failed" || status === "woke" || status === "done") return false;
  return status === "working" || status === "waiting" || !row.unread;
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
 * Where a thread belongs. A pinned thread stays at the very top until it is
 * unpinned. Threads that need you always stay at the top and running ones in
 * Working, even when settled: neither can be put away.
 */
function sectionOf(row: Pick<Row, "indicator" | "working" | "archived" | "snoozeUntil" | "pinned">): Section {
  if (row.pinned) return "pinned";
  if (row.indicator === "waiting-for-input") return "main";
  if (row.working || WORKING.has(row.indicator)) return "work";
  if (row.archived) return row.snoozeUntil !== null ? "snoozed" : "settled";
  return "main";
}

/** bb's own order for pinned threads: the user's manual order, then the newest pin first. */
function comparePinned(left: PluginSidebarThread, right: PluginSidebarThread): number {
  if (left.pinSortKey !== null && right.pinSortKey !== null && left.pinSortKey !== right.pinSortKey) {
    return left.pinSortKey < right.pinSortKey ? -1 : 1;
  }
  return (
    (right.pinnedAt ?? 0) - (left.pinnedAt ?? 0) ||
    right.createdAt - left.createdAt ||
    (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
  );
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

/** The status, or the time, at the end of the first line. */
function StatusSlot({
  row,
  status,
  opening,
  onDismissWoke,
}: {
  row: Row;
  status: StatusKind | null;
  opening: boolean;
  onDismissWoke: () => void;
}) {
  if (opening) return <span className="text-xs text-muted-foreground">{LABELS.opening}</span>;
  if (row.section === "snoozed" && row.snoozeUntil !== null) {
    // The clock tells a wake time from an age at a glance.
    return (
      <span className="inline-flex items-center gap-1 text-xs tabular-nums text-sky-500">
        <Glyph name="alarm-clock" className="size-3" />
        {wakeIn(row.snoozeUntil)}
      </span>
    );
  }
  if (status === "woke") {
    return (
      <button
        type="button"
        title={LABELS.dismissWoke}
        aria-label={LABELS.dismissWoke}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onDismissWoke();
        }}
        className="pointer-events-auto inline-flex items-center gap-1 rounded-sm text-xs font-medium text-amber-500 hover:underline"
      >
        <Glyph name="alarm-clock" className="size-3" />
        <span role="status">{LABELS.woke}</span>
      </button>
    );
  }
  if (status !== null) {
    const { label, glyph, className } = STATUS[status];
    return (
      <span className={cn("inline-flex items-center gap-1 text-xs font-medium", className)}>
        <Glyph name={glyph} className={cn("size-3", status === "working" && "animate-pulse")} />
        {LABELS[label]}
      </span>
    );
  }
  return (
    <span className="text-xs tabular-nums text-muted-foreground">
      {shortTime(row.section === "settled" ? row.settledAt : row.at)}
    </span>
  );
}

function ThreadRowView({
  row,
  active,
  opening,
  providerName,
  provider,
  actions,
  menuOpen,
  onDismissWoke,
}: {
  row: Row;
  active: boolean;
  opening: boolean;
  providerName: string | null;
  provider: { id: string } | null;
  /** Settle / snooze, shown in the status's place on hover. */
  actions: ReactNode;
  menuOpen: boolean;
  onDismissWoke: () => void;
}) {
  const badge = badgeOf(row.projectName);
  const status = statusOf(row);
  const quiet = recedes(row, status, active);
  // Woke stays in view next to the buttons; anything else gives them its place.
  const yields = actions !== null && status !== "woke";
  return (
    <div
      className={cn(
        // The row's link lies underneath; only the buttons here take clicks.
        "pointer-events-none relative flex h-full flex-col justify-center gap-0.5 rounded-md px-2 py-1",
        active ? "bg-accent text-accent-foreground" : "group-hover/peers-line-row:bg-accent/60",
        opening && "opacity-60",
        quiet && status === "working" && "opacity-70 transition-opacity group-hover/peers-line-row:opacity-100",
      )}
    >
      <div className="flex h-5 min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
        <span
          className={cn(
            "flex h-4 min-w-5 shrink-0 items-center justify-center rounded px-0.5 text-[9px] font-semibold leading-none transition",
            badge.color,
            (!active || row.section === "settled") &&
              "opacity-40 grayscale group-hover/peers-line-row:opacity-100 group-hover/peers-line-row:grayscale-0",
          )}
          aria-hidden
        >
          {badge.letters}
        </span>
        <span className="min-w-0 flex-1 truncate">{row.projectName}</span>
        {row.pinned ? (
          <span className="flex shrink-0 items-center text-muted-foreground" title={LABELS.pinned} aria-label={LABELS.pinned}>
            <Glyph name="pin" className="size-3" />
          </span>
        ) : null}
        <span
          className={cn(
            "flex shrink-0 items-center",
            yields && (menuOpen ? "hidden" : "group-hover/peers-line-row:hidden"),
          )}
        >
          <StatusSlot row={row} status={status} opening={opening} onDismissWoke={onDismissWoke} />
        </span>
        {actions === null ? null : (
          <span
            data-row-actions
            className={cn(
              "pointer-events-auto relative -mr-1 flex h-5 shrink-0 items-stretch",
              menuOpen
                ? "opacity-100"
                : "w-0 overflow-hidden opacity-0 focus-within:w-auto focus-within:overflow-visible focus-within:opacity-100 group-hover/peers-line-row:w-auto group-hover/peers-line-row:overflow-visible group-hover/peers-line-row:opacity-100",
            )}
          >
            {actions}
          </span>
        )}
      </div>
      <div
        className={cn(
          "truncate text-sm",
          quiet ? "font-normal text-foreground/75 group-hover/peers-line-row:text-foreground" : "font-medium text-foreground",
        )}
      >
        {row.title}
      </div>
      <div className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
        <Icon name={machineIcon(row.machineName)} className="size-3 shrink-0" />
        <span className="min-w-0 flex-1 truncate">{row.machineName}</span>
        {provider === null ? null : (
          <span className="flex shrink-0 items-center">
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
}

function ActionButton({
  glyph,
  label,
  title,
  onClick,
}: {
  glyph: GlyphName;
  /** Shown next to the icon; without it the button is the icon alone. */
  label: string | null;
  title: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onClick();
      }}
      className="inline-flex h-full items-center gap-1 rounded-md px-1.5 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
    >
      <Glyph name={glyph} className="size-3" />
      {label === null ? null : <span className="whitespace-nowrap">{label}</span>}
    </button>
  );
}

function SnoozeMenu({ onPick }: { onPick: (until: number) => void }) {
  const presets = useMemo(snoozePresets, []);
  const [custom, setCustom] = useState<string | null>(null);
  const customAt = custom === null || custom === "" ? Number.NaN : new Date(custom).getTime();
  const customOk = Number.isFinite(customAt) && customAt > Date.now();
  const stop = (event: { preventDefault(): void; stopPropagation(): void }) => {
    event.preventDefault();
    event.stopPropagation();
  };
  const itemClass =
    "flex w-full items-center justify-between gap-4 rounded px-2 py-1 text-left text-sm hover:bg-accent focus-visible:bg-accent focus-visible:outline-none";
  return (
    <div
      role="menu"
      className="absolute right-0 top-6 z-30 w-52 rounded-md border border-border bg-popover p-1 text-popover-foreground shadow-md"
    >
      {presets.map((preset) => (
        <button
          key={preset.key}
          type="button"
          role="menuitem"
          onClick={(event) => {
            stop(event);
            onPick(preset.wake());
          }}
          className={itemClass}
        >
          <span className="truncate">{preset.label}</span>
          {preset.detail === "" ? null : (
            <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{preset.detail}</span>
          )}
        </button>
      ))}
      <div className="-mx-1 my-1 h-px bg-border" />
      {custom === null ? (
        <button
          type="button"
          role="menuitem"
          onClick={(event) => {
            stop(event);
            setCustom(localInputValue(Date.now() + 60 * 60_000));
          }}
          className={itemClass}
        >
          {LABELS.custom}
        </button>
      ) : (
        <div className="flex items-center gap-1 px-1 py-1" onClick={(event) => event.stopPropagation()}>
          <input
            type="datetime-local"
            value={custom}
            autoFocus
            onChange={(event) => setCustom(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && customOk) onPick(customAt);
            }}
            className="min-w-0 flex-1 rounded border border-input bg-background px-1.5 py-0.5 text-xs"
          />
          <button
            type="button"
            disabled={!customOk}
            onClick={(event) => {
              stop(event);
              if (customOk) onPick(customAt);
            }}
            className="shrink-0 rounded bg-primary px-2 py-0.5 text-xs text-primary-foreground disabled:opacity-50"
          >
            {LABELS.snooze}
          </button>
        </div>
      )}
    </div>
  );
}

/** Settle / snooze, in the status's place on hover. */
function RowActions({
  row,
  menuOpen,
  onMenu,
  onSettle,
  onSnooze,
  onUnpin,
}: {
  row: Row;
  menuOpen: boolean;
  onMenu: (open: boolean) => void;
  onSettle: (settled: boolean) => void;
  onSnooze: (until: number | null) => void;
  onUnpin: () => void;
}) {
  if (row.pinned) {
    return <ActionButton glyph="pin-off" label={LABELS.unpin} title={LABELS.unpinThread} onClick={onUnpin} />;
  }
  if (row.section === "snoozed") {
    return <ActionButton glyph="alarm-clock-off" label={LABELS.wake} title={LABELS.wakeThread} onClick={() => onSnooze(null)} />;
  }
  if (row.section === "settled") {
    return <ActionButton glyph="undo-2" label={LABELS.unsettle} title={LABELS.unsettleThread} onClick={() => onSettle(false)} />;
  }
  return (
    <>
      <ActionButton glyph="clock" label={null} title={LABELS.snoozeThread} onClick={() => onMenu(!menuOpen)} />
      <ActionButton glyph="check" label={LABELS.settle} title={LABELS.settleThread} onClick={() => onSettle(true)} />
      {menuOpen ? (
        <SnoozeMenu
          onPick={(until) => {
            onMenu(false);
            onSnooze(until);
          }}
        />
      ) : null}
    </>
  );
}

/** Each fold's tint and icon, so the headers stand apart from the rows. */
const SECTION_LOOK: Record<FoldSection, { glyph: GlyphName; className: string }> = {
  work: { glyph: "circle-dashed", className: "bg-sky-500/10 text-sky-500 hover:bg-sky-500/15" },
  snoozed: { glyph: "alarm-clock", className: "bg-violet-500/10 text-violet-500 hover:bg-violet-500/15" },
  settled: { glyph: "circle-check", className: "bg-emerald-500/10 text-emerald-500 hover:bg-emerald-500/15" },
};

/** A fold header: icon and label, its count, and a chevron at the end. */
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
      className={cn(
        "flex h-full w-full items-center gap-1.5 rounded-md px-2 text-left text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
        SECTION_LOOK[section].className,
      )}
    >
      <Glyph name={SECTION_LOOK[section].glyph} className="size-3 shrink-0" />
      <span className="min-w-0 truncate">{LABELS[section]}</span>
      <span aria-hidden className="h-px min-w-2 flex-1" />
      <span className="font-normal tabular-nums opacity-80">
        {count}
        {more ? "+" : ""}
      </span>
      <Glyph name="chevron-down" className={cn("size-3 transition-transform", collapsed && "-rotate-90")} />
    </button>
  );
}

/** A row to measure: every line filled, with Japanese text since its font can make a line taller. */
const PROBE_ROW: Row = {
  key: "probe",
  title: "Ag あ",
  projectName: "Ag あ",
  machineName: "Ag あ",
  providerId: null,
  indicator: "none",
  unread: false,
  working: false,
  at: 0,
  local: null,
  peer: null,
  target: { localThreadId: null, peer: null },
  archived: false,
  pinned: false,
  settledAt: 0,
  section: "main",
  snoozeUntil: null,
  wokeAt: null,
};

/** The space a row takes: the probe row's height and the gap, following bb's text sizes. */
function useRowHeight(probe: HTMLElement | null): number {
  const [height, setHeight] = useState(ROW_HEIGHT);
  useLayoutEffect(() => {
    if (probe === null) return;
    const update = (content: number) => {
      // A hidden sidebar measures 0; keep the last height.
      if (content > 0) setHeight(Math.ceil(content) + ROW_GAP);
    };
    update(probe.offsetHeight);
    // The border box is the layout size, unchanged by a transform such as the sidebar sliding in.
    const observer = new ResizeObserver(([entry]) => update(entry?.borderBoxSize?.[0]?.blockSize ?? probe.offsetHeight));
    observer.observe(probe);
    return () => observer.disconnect();
  }, [probe]);
  return height;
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

/** Settled and snoozed threads open somewhere right now, still listed where they were. */
function useHolds(): ReadonlyMap<string, Hold> {
  const rpc = useRpc<typeof rpcContract>();
  const [holds, setHolds] = useState<ReadonlyMap<string, Hold>>(new Map());
  const reload = useCallback(() => {
    rpc.call("holds_list", null).then(
      ({ holds: list }) => setHolds(new Map(list.map((hold) => [hold.key, hold]))),
      () => undefined,
    );
  }, [rpc]);
  useEffect(() => reload(), [reload]);
  useRealtime(SNOOZES_CHANGED, () => reload());
  return holds;
}

interface Pending {
  archived: boolean;
  snoozeUntil: number | null;
  /** Which action set it, so an older action's timeout leaves a newer one alone. */
  id: number;
}

export function PeersLineThreadList({ activeThreadId, onNavigate, experimental_scrollElement }: PluginThreadListProps) {
  const lang = useLanguage();
  const sidebar = useSidebarThreads({ experimental_lifecycles: LIFECYCLES });
  const { state: peers, refresh: refreshPeers } = usePeerThreads();
  const { snoozes, reload: reloadSnoozes } = useSnoozes();
  const holds = useHolds();
  const { providers } = useProviders();
  const sdk = useSdk();
  const rpc = useRpc<typeof rpcContract>();
  const nav = useBbNavigate();
  const [opening, setOpening] = useState<string | null>(null);
  const [list, setList] = useState<HTMLDivElement | null>(null);
  const [probe, setProbe] = useState<HTMLDivElement | null>(null);
  const rowHeight = useRowHeight(probe);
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
      const sleeping = snooze !== undefined && snooze.wokeAt === null;
      const action = pending.get(row.key);
      // Open to read or answer (so unarchived in bb): listed where it was
      // until it is written to or answers.
      const held = holds.get(row.key);
      const quiet =
        held !== undefined &&
        !row.working &&
        row.at <= held.since &&
        row.indicator !== "waiting-for-input" &&
        (held.section === "settled" || sleeping);
      const archived = action?.archived ?? (quiet || row.archived);
      const snoozeUntil = action !== undefined ? action.snoozeUntil : sleeping ? snooze.until : null;
      const sorted = { ...row, archived, snoozeUntil, settledAt: quiet ? held.settledAt : row.settledAt };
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
            pinned: thread.pinnedAt !== null,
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
          pinned: thread.pinnedAt !== null,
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
          // Pins belong to a bb; open it here to pin it here.
          pinned: false,
          settledAt: thread.archivedAt ?? thread.activityAt,
        }),
      );
    }
    return out;
  }, [localThreads, peers, sidebar.projects, targets, snoozes, holds, pending, lang]);

  // A thread opened here from a peer follows the peer's settled state, so
  // bb's own lists agree with it. Each change is made once. A held thread is
  // unarchived on both while it is open.
  const synced = useRef(new Set<string>());
  useEffect(() => {
    for (const row of rows) {
      const local = row.local;
      if (local === null || row.target.peer === null || pending.has(row.key) || holds.has(row.key)) continue;
      // A pinned thread is never settled; the effect below brings the peer's back.
      if (row.pinned) continue;
      if (local.isArchived === row.archived) continue;
      const mark = `${local.id}:${row.archived}`;
      if (synced.current.has(mark)) continue;
      synced.current.add(mark);
      void (row.archived ? sdk.threads.archive({ threadId: local.id }) : sdk.threads.unarchive({ threadId: local.id })).catch(
        () => undefined,
      );
    }
  }, [rows, pending, holds, sdk]);

  const items = useMemo(() => {
    const by: Record<Section, Row[]> = { pinned: [], main: [], work: [], snoozed: [], settled: [] };
    for (const row of rows) by[row.section].push(row);
    by.pinned.sort((a, b) => (a.local !== null && b.local !== null ? comparePinned(a.local, b.local) : 0));
    by.main.sort((a, b) => Math.max(b.at, b.wokeAt ?? 0) - Math.max(a.at, a.wokeAt ?? 0));
    by.work.sort((a, b) => b.at - a.at);
    by.snoozed.sort((a, b) => (a.snoozeUntil ?? 0) - (b.snoozeUntil ?? 0));
    by.settled.sort((a, b) => b.settledAt - a.settledAt);
    const archivedMore = sidebar.experimental_archived?.hasNextPage === true;
    const out: Item[] = [...by.pinned, ...by.main].map((row) => ({ kind: "row", row }));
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
      const height = item.kind === "row" ? rowHeight : item.kind === "header" ? HEADER_HEIGHT : MORE_HEIGHT;
      const entry = { item, top, height };
      top += height;
      return entry;
    });
  }, [items, rowHeight]);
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
      // Brought back by hand: it stays in the list until it answers again,
      // even when opened and left (and an open one stops being held).
      if (!archived && row.local !== null) await rpc.call("keep", { key: row.key });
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

  const unpin = async (row: Row) => {
    if (row.local === null) return;
    try {
      await sdk.threads.unpin({ threadId: row.local.id });
    } catch (cause) {
      showErrorToast({ error: cause, fallbackMessage: LABELS.actionFailed });
    }
  };

  // A pinned thread is never settled or snoozed: one settled elsewhere (bb's
  // own Archive, the other computer) or pinned while settled comes back.
  const restored = useRef(new Set<string>());
  useEffect(() => {
    for (const row of rows) {
      if (!row.pinned || row.local === null || pending.has(row.key) || holds.has(row.key)) continue;
      const snooze = snoozes.get(row.key);
      const sleeping = snooze !== undefined && snooze.wokeAt === null;
      if (!row.archived && !row.local.isArchived && !sleeping) continue;
      const mark = `${row.key}:${row.settledAt}:${snooze?.until ?? ""}`;
      if (restored.current.has(mark)) continue;
      restored.current.add(mark);
      void setArchived(row, false, sleeping ? null : undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- setArchived reads the latest state
  }, [rows, pending, holds, snoozes]);

  /** Clear a woken thread's Woke mark: its snooze record is no longer needed. */
  const dismissWoke = (key: string) => {
    rpc.call("snooze_clear", { key }).then(reloadSnoozes, () => undefined);
  };

  // Opening a woken thread counts as seeing it, as clicking Woke does.
  const activeWoke = rows.find(
    (row) => row.local !== null && row.local.id === activeThreadId && statusOf(row) === "woke",
  )?.key;
  useEffect(() => {
    if (activeWoke !== undefined) dismissWoke(activeWoke);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per woken thread opened
  }, [activeWoke]);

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
        <div ref={setProbe} aria-hidden className="pointer-events-none invisible absolute inset-x-0 top-0">
          <ThreadRowView
            row={PROBE_ROW}
            active={false}
            opening={false}
            providerName={null}
            provider={null}
            actions={null}
            menuOpen={false}
            onDismissWoke={() => undefined}
          />
        </div>
        {visible.map(({ item, top, height }) => {
          if (item.kind === "header") {
            return (
              <div key={`header:${item.section}`} className="absolute inset-x-0 py-1" style={{ top, height }}>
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
          const active = row.local !== null && row.local.id === activeThreadId;
          const menuOpen = menuFor === row.key;
          // Threads that need you or are working cannot be put away; a pinned one can only be unpinned.
          const canAct = row.pinned || (row.section !== "work" && row.indicator !== "waiting-for-input");
          const linkClass =
            "absolute inset-0 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70";
          return (
            <div
              key={row.key}
              className="group/peers-line-row absolute inset-x-0"
              style={{ top, height: height - ROW_GAP, zIndex: menuOpen ? 30 : undefined }}
            >
              {row.local !== null ? (
                <ThreadActionsContextMenu thread={row.local}>
                  <a
                    href={row.local.href}
                    onClick={() => onNavigate()}
                    aria-current={active ? "page" : undefined}
                    aria-label={row.title}
                    className={linkClass}
                  />
                </ThreadActionsContextMenu>
              ) : (
                <button
                  type="button"
                  onClick={() => void openPeer(row)}
                  disabled={opening !== null}
                  aria-label={row.title}
                  className={linkClass}
                />
              )}
              <ThreadRowView
                row={row}
                active={active}
                opening={opening === row.key}
                provider={provider as { id: string } | null}
                providerName={row.providerId === null ? null : (providerById.get(row.providerId)?.displayName ?? null)}
                menuOpen={menuOpen}
                onDismissWoke={() => dismissWoke(row.key)}
                actions={
                  canAct ? (
                    <RowActions
                      row={row}
                      menuOpen={menuOpen}
                      onMenu={(open) => setMenuFor(open ? row.key : null)}
                      onSettle={(settled) => void setArchived(row, settled, undefined)}
                      onSnooze={(until) => void setArchived(row, until !== null, until)}
                      onUnpin={() => void unpin(row)}
                    />
                  ) : null
                }
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}
