// New thread, as in T3 Code: the sidebar's New thread button opens "New thread
// in…", every project on every machine of this bb with where it is. Choosing
// one opens the new thread composer in that project on that machine, so the
// composer's machine and model pickers are bb's own and show that machine's
// agents and models. A project only a connected computer's own bb has is added
// here (its folder on that computer) the first time it is chosen.
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from "react";
import { createPortal } from "react-dom";
import {
  experimental_SidebarNavigationIcon as SidebarNavigationIcon,
  experimental_showErrorToast as showErrorToast,
  experimental_useSidebarNavigation as useSidebarNavigation,
  experimental_useSidebarNavigationSplit as useSidebarNavigationSplit,
  experimental_usePluginId as usePluginId,
  useBbContext,
  useBbNavigate,
  useComposers,
  useRpc,
  type ComposerSelection,
  type ExperimentalSidebarHeaderProps,
  type ExperimentalSidebarNavigationProps,
  type PluginComposerApi,
} from "@get-bb/plugin-sdk/app";
import { PEERS_PROVIDER_ID, PERSONAL_PROJECT_ID } from "@/bridge/target";
import type { NewThreadHost, NewThreadRow, NewThreadTargets, rpcContract } from "@/contract";
import { Icon } from "@/components/ui/icon";
import { cn, formatHomePathForDisplay } from "@/lib/utils";
import { errorText, t, useLanguage, usePeersChanges } from "./shared";

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;

const NEW_THREAD_ID = "__bb__/new-thread";
const STALE_MS = 15_000;

// bb's own Rail header button (navigation/rail), so this one looks the same.
const HEADER_BUTTON_CLASS =
  "flex w-full min-w-0 items-center justify-start gap-2 overflow-hidden rounded-md pl-2 pr-0 text-sm font-normal transition-none " +
  "cursor-pointer text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground " +
  "h-[var(--bb-sidebar-row-height)] max-md:pointer-coarse:h-[var(--bb-sidebar-row-height-coarse)] " +
  "outline-none ring-sidebar-ring focus-visible:ring-2 disabled:cursor-default disabled:opacity-70 " +
  "max-md:pointer-coarse:[&_[data-icon-root]]:size-5";
const KBD_CLASS =
  "pointer-events-none inline-flex shrink-0 items-center justify-center whitespace-nowrap rounded-sm bg-state-hover " +
  "px-1.5 py-1 font-sans text-xs font-normal leading-none tabular-nums text-subtle-foreground opacity-60";

// ---- Every project on every machine, shared by the button and the picker ------------

let targets: NewThreadTargets | null = null;
let targetsError: string | null = null;
let fetchedAt = 0;
let loadingTargets = false;
const targetListeners = new Set<() => void>();

function notifyTargets(): void {
  for (const listener of targetListeners) listener();
}

function useNewThreadTargets() {
  const rpc = useRpc<typeof rpcContract>();
  const [, bump] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    targetListeners.add(bump);
    return () => {
      targetListeners.delete(bump);
    };
  }, []);
  const load = useCallback(
    (force = false) => {
      if (loadingTargets) return;
      if (!force && targets !== null && Date.now() - fetchedAt < STALE_MS) return;
      loadingTargets = true;
      notifyTargets();
      rpc
        .call("new_thread_targets", null)
        .then((value) => {
          targets = value;
          targetsError = null;
        })
        .catch((cause: unknown) => {
          targetsError = errorText(cause);
        })
        .finally(() => {
          fetchedAt = Date.now();
          loadingTargets = false;
          notifyTargets();
        });
    },
    [rpc],
  );
  usePeersChanges((change) => {
    // A computer was connected or disconnected.
    if (change.threadId === null) fetchedAt = 0;
  });
  return { targets, error: targetsError, loading: loadingTargets, load };
}

// ---- Opening the picker -------------------------------------------------------------

let pickerOpen = false;
const pickerListeners = new Set<() => void>();

function setPickerOpen(open: boolean): void {
  pickerOpen = open;
  for (const listener of pickerListeners) listener();
}

function usePickerOpen(): boolean {
  const [, bump] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    pickerListeners.add(bump);
    return () => {
      pickerListeners.delete(bump);
    };
  }, []);
  return pickerOpen;
}

/** Whether a key press is the shortcut bb shows for New thread (aria-keyshortcuts form, e.g. "Control+Shift+O"). */
function matchesAriaShortcut(event: KeyboardEvent, aria: string): boolean {
  return aria.split(" ").some((combo) => {
    const parts = combo.split("+");
    const key = parts.pop();
    if (key === undefined || key === "") return false;
    const mods = new Set(parts.map((part) => part.toLowerCase()));
    if (event.ctrlKey !== mods.has("control")) return false;
    if (event.metaKey !== mods.has("meta")) return false;
    if (event.altKey !== mods.has("alt")) return false;
    if (event.shiftKey !== mods.has("shift")) return false;
    const pressed = event.code.startsWith("Key") ? event.code.slice(3) : event.key;
    return pressed.toLowerCase() === key.toLowerCase();
  });
}

// ---- Handing the choice to the composer ---------------------------------------------

/** A project and the machine its new thread runs on. */
interface NewThreadChoice {
  projectId: string;
  hostId: string;
  machine: string;
}

const QUEUE_MS = 15_000;
let queued: { choice: NewThreadChoice; at: number } | null = null;
const queueListeners = new Set<() => void>();

function queueNewThread(choice: NewThreadChoice): void {
  queued = { choice, at: Date.now() };
  for (const listener of queueListeners) listener();
}

type Environment = NonNullable<ComposerSelection["environment"]>;

/** The machine a composer's environment runs on, when it says. */
function hostOfSelection(selection: ComposerSelection | null | undefined): string | null {
  const environment = selection?.environment;
  if (environment?.type === "host") return environment.hostId ?? null;
  // bb's own environments ("project-checkout", "worktree", …) on a machine.
  if (environment?.type === "provider" && environment.machine?.type === "existing") return environment.machine.hostId;
  return null;
}

/** The same environment on another machine: the checkout or worktree kind kept. */
function onMachine(environment: Environment | undefined, hostId: string, projectId: string): Environment {
  if (environment?.type === "provider" && environment.machine?.type === "existing") {
    return { ...environment, machine: { type: "existing", hostId } };
  }
  if (environment?.type === "host") return { ...environment, hostId };
  return {
    type: "host",
    hostId,
    workspace: projectId === PERSONAL_PROJECT_ID ? { type: "personal" } : { type: "unmanaged", path: null },
  };
}

/**
 * Settle the composer bb opened on the chosen machine. bb picks the machine
 * itself; this keeps it there, and moves off the Peers agent (a thread handed
 * to another computer's own bb) to the machine's own agent.
 */
async function applyNewThread(composer: PluginComposerApi, rpc: Rpc, choice: NewThreadChoice): Promise<void> {
  let selection: ComposerSelection = composer.selection ?? {};
  if (hostOfSelection(selection) !== choice.hostId) {
    selection = await composer.setSelection({
      environment: onMachine(selection.environment, choice.hostId, choice.projectId),
    });
  }
  if (selection.providerId === undefined || selection.providerId === PEERS_PROVIDER_ID) {
    const { providerId, model } = await rpc.call("new_thread_execution", {
      projectId: choice.projectId,
      hostId: choice.hostId,
    });
    if (providerId !== null) await composer.setSelection({ providerId, ...(model === null ? {} : { model }) });
  }
}

/** Hand a queued choice to the new thread composer once it shows the chosen project. */
function useQueuedNewThread(): void {
  const rpc = useRpc<typeof rpcContract>();
  const composers = useComposers();
  const [tick, bump] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    queueListeners.add(bump);
    return () => {
      queueListeners.delete(bump);
    };
  }, []);
  const wanted = queued?.choice.projectId ?? null;
  const composer = composers.find(
    (candidate) => candidate.scope.kind === "new-thread" && candidate.scope.projectId === wanted,
  );
  useEffect(() => {
    if (queued === null) return;
    if (Date.now() - queued.at > QUEUE_MS) {
      queued = null;
      return;
    }
    if (composer === undefined) {
      // The screen is still opening; look again shortly.
      const timer = setTimeout(bump, 100);
      return () => clearTimeout(timer);
    }
    const { choice } = queued;
    queued = null;
    applyNewThread(composer, rpc, choice).catch((cause: unknown) =>
      showErrorToast({ error: cause, fallbackMessage: t("Could not switch to {name}", { name: choice.machine }) }),
    );
    return undefined;
  }, [composer, rpc, tick]);
}

// ---- The sidebar: bb's Rail, with New thread opening the picker ---------------------

/** The rail column itself is bb's own. */
export function NewThreadRail(props: ExperimentalSidebarNavigationProps) {
  const Original = props.experimental_Original;
  return <Original />;
}

/** The sidebar header's New thread button: opens "New thread in…". */
export function NewThreadHeader(_props: ExperimentalSidebarHeaderProps) {
  const { items, actions, isShortcutModifierHeld } = useSidebarNavigation();
  const split = useSidebarNavigationSplit(NEW_THREAD_ID);
  const { load } = useNewThreadTargets();
  const item = items.find((candidate) => candidate.id === NEW_THREAD_ID);
  // bb's New thread shortcut opens the picker too, while this Rail is in use.
  const aria = item?.shortcut?.ariaKeyShortcuts ?? null;
  useEffect(() => {
    if (aria === null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.repeat || !matchesAriaShortcut(event, aria)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      load();
      setPickerOpen(!pickerOpen);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [aria, load]);
  if (item === undefined) return null;
  const shortcut = isShortcutModifierHeld ? item.shortcut : null;
  const onClick = (event: ReactMouseEvent<HTMLButtonElement>) => {
    // Ctrl/Cmd-click splits and Shift-click starts in the project in view, as bb's own button and T3 Code do.
    if (event.metaKey || event.ctrlKey) {
      actions.activate(item.id, { target: "split" });
      return;
    }
    if (event.shiftKey) {
      actions.activate(item.id, { target: "current" });
      return;
    }
    load();
    setPickerOpen(true);
  };
  return (
    <button
      type="button"
      className={cn(HEADER_BUTTON_CLASS, "w-auto flex-1")}
      disabled={item.isDisabled}
      aria-keyshortcuts={item.shortcut?.ariaKeyShortcuts}
      aria-label={item.shortcut ? `${item.label} (${item.shortcut.label})` : item.label}
      aria-haspopup="dialog"
      {...split.splitProps}
      onPointerEnter={() => load()}
      onClick={onClick}
    >
      <SidebarNavigationIcon icon={item.icon} className="size-4 shrink-0" />
      <span className="min-w-0 flex-1 truncate text-left">{item.label}</span>
      {shortcut ? (
        <kbd aria-hidden="true" className={KBD_CLASS}>
          {shortcut.label}
        </kbd>
      ) : null}
    </button>
  );
}

// ---- The picker ------------------------------------------------------------------------

interface Row {
  key: string;
  title: string;
  machine: string;
  remote: boolean;
  path: string | null;
  current: boolean;
  haystack: string;
  /** The project here, null while only the other computer's own bb has it. */
  projectId: string | null;
  hostId: string;
  ready: boolean;
}

function initials(name: string): string {
  const letters = name.replace(/[^\p{L}\p{N}]+/gu, "");
  return (letters.slice(0, 2) || "?").toUpperCase();
}

function buildRows(value: NewThreadTargets, current: { projectId: string | null; hostId: string | null }): Row[] {
  const hosts = new Map<string, NewThreadHost>(value.hosts.map((host) => [host.id, host]));
  const local = value.hosts.find((host) => host.local);
  const row = (input: NewThreadRow, title: string): Row | null => {
    const host = hosts.get(input.hostId);
    // A machine that is offline cannot start a thread.
    if (host === undefined || !host.connected) return null;
    return {
      key: input.key,
      title,
      machine: host.name,
      remote: !host.local,
      path: input.path,
      current: false,
      haystack: [title, host.name, input.path ?? ""].join("\n").toLowerCase(),
      projectId: input.projectId,
      hostId: input.hostId,
      ready: input.ready,
    };
  };

  // One group per project, this computer's folder first.
  interface Group {
    name: string;
    projectId: string | null;
    rows: Row[];
  }
  const groups = new Map<string, Group>();
  for (const input of value.rows) {
    const built = row(input, input.name);
    if (built === null) continue;
    const key = input.projectId ?? `name:${input.name.normalize("NFC").trim().toLowerCase()}`;
    let group = groups.get(key);
    if (group === undefined) {
      group = { name: input.name, projectId: input.projectId, rows: [] };
      groups.set(key, group);
    }
    group.rows.push(built);
  }
  for (const group of groups.values()) {
    group.rows.sort((a, b) => {
      if (a.remote !== b.remote) return a.remote ? 1 : -1;
      return a.machine.localeCompare(b.machine, undefined, { sensitivity: "base", numeric: true });
    });
  }

  // The project in view first ("Current"), on the machine its composer is on.
  const currentGroup =
    current.projectId === null || current.projectId === PERSONAL_PROJECT_ID ? undefined : groups.get(current.projectId);
  if (currentGroup !== undefined) {
    const mark =
      currentGroup.rows.find((candidate) => candidate.hostId === current.hostId) ??
      currentGroup.rows.find((candidate) => !candidate.remote) ??
      currentGroup.rows[0];
    if (mark !== undefined) mark.current = true;
  }
  const ordered = [...groups.values()].sort((a, b) => {
    if ((a === currentGroup) !== (b === currentGroup)) return a === currentGroup ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true });
  });
  const rows = ordered.flatMap((group) => group.rows);
  if (local !== undefined && local.connected) {
    rows.push({
      key: "no-project",
      title: t("No project"),
      machine: local.name,
      remote: false,
      path: null,
      current: current.projectId === PERSONAL_PROJECT_ID,
      haystack: [t("No project"), local.name].join("\n").toLowerCase(),
      projectId: PERSONAL_PROJECT_ID,
      hostId: local.id,
      ready: true,
    });
  }
  return rows;
}

function matches(row: Row, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/u).filter((word) => word !== "");
  return words.every((word) => row.haystack.includes(word));
}

function PickerRow({
  row,
  active,
  busy,
  onHover,
  onChoose,
  refCallback,
}: {
  row: Row;
  active: boolean;
  busy: boolean;
  onHover: () => void;
  onChoose: () => void;
  refCallback: (element: HTMLButtonElement | null) => void;
}) {
  const personal = row.projectId === PERSONAL_PROJECT_ID;
  return (
    <button
      ref={refCallback}
      id={`peers-new-thread-${row.key}`}
      type="button"
      role="option"
      aria-selected={active}
      aria-busy={busy}
      onMouseMove={onHover}
      onClick={onChoose}
      className={cn(
        "flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-sm outline-none",
        active && "bg-accent text-accent-foreground",
      )}
    >
      <span
        aria-hidden="true"
        className="flex size-6 shrink-0 items-center justify-center rounded-md bg-muted text-[10px] font-medium text-muted-foreground"
      >
        {personal ? <Icon name="Circle" className="size-3" /> : initials(row.title)}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate">{row.title}</span>
        <span className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
          {busy ? (
            <span className="truncate">{t("Adding the project on {name}…", { name: row.machine })}</span>
          ) : (
            <>
              {row.current ? (
                <>
                  <span className="shrink-0">{t("Current")}</span>
                  <span aria-hidden="true">·</span>
                </>
              ) : null}
              <span className="inline-flex min-w-0 shrink-0 items-center gap-1">
                {row.remote ? <Icon name="Laptop" className="size-3 shrink-0" /> : null}
                <span className="max-w-[14rem] truncate">{row.machine}</span>
              </span>
              {row.path !== null ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="min-w-0 flex-1 truncate">{formatHomePathForDisplay(row.path)}</span>
                </>
              ) : null}
            </>
          )}
        </span>
      </span>
      {busy ? <Icon name="Spinner" className="size-4 shrink-0 animate-spin text-muted-foreground" /> : null}
    </button>
  );
}

function NewThreadPicker({ onClose }: { onClose: () => void }) {
  const pluginId = usePluginId();
  const navigate = useBbNavigate();
  const context = useBbContext();
  const composers = useComposers();
  const rpc = useRpc<typeof rpcContract>();
  const { targets: value, error, loading, load } = useNewThreadTargets();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());

  // The menu opens on fresh facts: a project may have been added on a computer meanwhile.
  useEffect(() => load(true), [load]);
  useEffect(() => inputRef.current?.focus(), []);

  const newThreadComposer = composers.find((composer) => composer.scope.kind === "new-thread");
  const currentProjectId =
    context.projectId ??
    (newThreadComposer?.scope.kind === "new-thread" ? newThreadComposer.scope.projectId : null) ??
    null;
  const currentHostId = hostOfSelection(newThreadComposer?.selection);

  const rows = useMemo(
    () => (value === null ? [] : buildRows(value, { projectId: currentProjectId, hostId: currentHostId })),
    [value, currentProjectId, currentHostId],
  );
  const shown = useMemo(() => rows.filter((row) => matches(row, query)), [rows, query]);
  const activeIndex = shown.length === 0 ? -1 : Math.min(active, shown.length - 1);
  const activeRow = activeIndex === -1 ? undefined : shown[activeIndex];

  useEffect(() => setActive(0), [query]);
  useEffect(() => {
    if (activeRow !== undefined) rowRefs.current.get(activeRow.key)?.scrollIntoView({ block: "nearest" });
  }, [activeRow]);

  const choose = async (row: Row) => {
    if (busyKey !== null) return;
    let projectId = row.projectId;
    if (!row.ready || projectId === null) {
      // Only that computer's own bb has it so far: add its folder there to this bb, once.
      if (row.path === null) return;
      setBusyKey(row.key);
      try {
        ({ projectId } = await rpc.call("new_thread_prepare", {
          projectId: row.projectId,
          name: row.title,
          hostId: row.hostId,
          path: row.path,
        }));
      } catch (cause) {
        setBusyKey(null);
        showErrorToast({ error: cause, fallbackMessage: t("Could not set it up on {name}", { name: row.machine }) });
        return;
      }
      fetchedAt = 0;
    }
    onClose();
    queueNewThread({ projectId, hostId: row.hostId, machine: row.machine });
    navigate.toCompose({ projectId, hostId: row.hostId, focusPrompt: true });
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown" || (event.ctrlKey && event.key === "n")) {
      event.preventDefault();
      setActive((index) => (shown.length === 0 ? 0 : (Math.min(index, shown.length - 1) + 1) % shown.length));
    } else if (event.key === "ArrowUp" || (event.ctrlKey && event.key === "p")) {
      event.preventDefault();
      setActive((index) =>
        shown.length === 0 ? 0 : (Math.min(index, shown.length - 1) - 1 + shown.length) % shown.length,
      );
    } else if (event.key === "Enter" && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (activeRow !== undefined) void choose(activeRow);
    } else if (event.key === "Escape") {
      event.preventDefault();
      onClose();
    }
  };

  // Machines that are offline, and computers whose own bb did not answer.
  const unreachable = useMemo(() => {
    if (value === null) return [];
    const lines = new Map<string, string | null>();
    for (const host of value.hosts) if (!host.connected) lines.set(host.name, null);
    for (const peer of value.unreachable) if (!lines.has(peer.label)) lines.set(peer.label, peer.error);
    return [...lines].map(([label, detail]) => ({ label, detail }));
  }, [value]);

  return createPortal(
    // Outside the plugin's own root, so mark it for the plugin's scoped styles.
    <div data-bb-plugin={pluginId} className="fixed inset-0 z-[80]" role="presentation">
      <div className="absolute inset-0 bg-black/30" aria-hidden="true" onClick={onClose} />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t("New thread in…")}
        className="absolute left-1/2 top-[12vh] flex max-h-[76vh] w-[min(40rem,calc(100vw-1.5rem))] -translate-x-1/2 flex-col overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-2xl"
      >
        <div className="flex items-center gap-2 border-b border-border px-3">
          <SidebarNavigationIcon icon={{ kind: "host", name: "new-thread" }} className="shrink-0 text-muted-foreground" />
          <span className="shrink-0 text-sm text-muted-foreground">{t("New thread in…")}</span>
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={onKeyDown}
            placeholder={t("Search projects and computers…")}
            aria-label={t("Search projects and computers…")}
            aria-activedescendant={activeRow === undefined ? undefined : `peers-new-thread-${activeRow.key}`}
            role="combobox"
            aria-expanded="true"
            className="h-11 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
          />
          {loading ? <Icon name="Spinner" className="size-4 shrink-0 animate-spin text-muted-foreground" /> : null}
        </div>
        <div role="listbox" className="min-h-0 flex-1 overflow-y-auto p-1.5">
          {value === null ? (
            <div className="px-2 py-3 text-sm text-muted-foreground">{error ?? t("Loading…")}</div>
          ) : (
            <>
              <div className="px-2 pb-1 pt-1 text-xs font-medium text-muted-foreground">{t("Projects")}</div>
              {shown.length === 0 ? (
                <div className="px-2 py-3 text-sm text-muted-foreground">{t("No matching projects")}</div>
              ) : (
                shown.map((row, index) => (
                  <PickerRow
                    key={row.key}
                    row={row}
                    active={index === activeIndex}
                    busy={row.key === busyKey}
                    onHover={() => setActive(index)}
                    onChoose={() => void choose(row)}
                    refCallback={(element) => {
                      if (element === null) rowRefs.current.delete(row.key);
                      else rowRefs.current.set(row.key, element);
                    }}
                  />
                ))
              )}
              {unreachable.map((line) => (
                <div
                  key={line.label}
                  title={line.detail ?? undefined}
                  className="flex items-center gap-2 px-2 py-1.5 text-xs text-muted-foreground"
                >
                  <Icon name="Laptop" className="size-3 shrink-0" />
                  <span className="truncate">
                    {line.label} · {t("Unreachable")}
                  </span>
                </div>
              ))}
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/**
 * Mounted once per window: the picker, and settling the composer once it
 * opens on the chosen machine (the sidebar may close on a phone before it does).
 */
export function NewThreadOverlay() {
  useLanguage();
  const open = usePickerOpen();
  const { load } = useNewThreadTargets();
  useQueuedNewThread();
  // Ready before the first click.
  useEffect(() => load(), [load]);
  return open ? <NewThreadPicker onClose={() => setPickerOpen(false)} /> : null;
}
