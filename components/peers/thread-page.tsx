// One remote thread: its conversation, pending approvals and questions, and a
// composer that sends follow-ups (with files and a model choice) to it.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ClipboardEvent, FormEvent, KeyboardEvent } from "react";
import {
  experimental_ThreadStatusGlyph as ThreadStatusGlyph,
  useBbNavigate,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type {
  ExecutionOptions,
  Interaction,
  OlderCursor,
  PeerServer,
  RemoteThread,
  Resolution,
  TimelineRow,
  rpcContract,
} from "@/contract";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { InteractionCards } from "./interactions";
import {
  AttachButton,
  AttachmentChips,
  Notice,
  errorText,
  fieldClass,
  useAttachments,
  useCoalescedLoader,
  usePeersChanges,
  usePolling,
} from "./shared";
import { TimelineRowView, turnKey, type TurnState } from "./timeline";

interface ThreadView {
  server: PeerServer;
  thread: RemoteThread;
  rows: TimelineRow[];
  olderCursor: OlderCursor | null;
  interactions: Interaction[];
  webUrl: string;
}

// Changes arrive as signals from the server side (its stream, or its own
// polling when the stream is down); these are only a safety net.
const LIVE_SAFETY_POLL_MS = 45_000;
const BUSY_POLL_MS = 12_000;
const IDLE_POLL_MS = 30_000;

function isWorking(thread: RemoteThread | undefined): boolean {
  return thread?.indicator === "runtime" || thread?.indicator === "queued-waiting";
}

function mergeRows(older: TimelineRow[], extra: TimelineRow[]): TimelineRow[] {
  const seen = new Set(older.map((row) => row.id));
  return [...older, ...extra.filter((row) => !seen.has(row.id))];
}

export function ThreadPage({ serverId, threadId }: { serverId: string; threadId: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const nav = useBbNavigate();
  const [opening, setOpening] = useState(false);
  const [view, setView] = useState<ThreadView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [older, setOlder] = useState<TimelineRow[]>([]);
  const [olderCursor, setOlderCursor] = useState<OlderCursor | null | undefined>(undefined);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [turns, setTurns] = useState<Record<string, TurnState>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [options, setOptions] = useState<ExecutionOptions | null>(null);
  const [model, setModel] = useState("");
  const scroller = useRef<HTMLDivElement | null>(null);
  const atBottom = useRef(true);
  const lastRowId = useRef<string | null>(null);
  const viewRef = useRef<ThreadView | null>(null);
  const olderRef = useRef<TimelineRow[]>([]);
  const markedRead = useRef<string | null>(null);
  const reportError = useCallback((message: string) => setError(message), []);
  const attachments = useAttachments(reportError);

  useEffect(() => {
    setView(null);
    setError(null);
    setOlder([]);
    setOlderCursor(undefined);
    setTurns({});
    setExpanded(new Set());
    setOptions(null);
    setModel("");
    setNotice(null);
    viewRef.current = null;
    olderRef.current = [];
    lastRowId.current = null;
    atBottom.current = true;
  }, [serverId, threadId]);

  const load = useCallback(async () => {
    try {
      const next = await rpc.call("thread_view", { serverId, threadId });
      const previous = viewRef.current;
      if (previous !== null && previous.thread.id === next.thread.id && olderRef.current.length > 0) {
        // Rows that slid out of the newest page sit between the loaded older
        // rows and the new page; keep them.
        const ids = new Set(next.rows.map((row) => row.id));
        const slid = previous.rows.filter((row) => !ids.has(row.id));
        if (slid.length > 0) {
          olderRef.current = mergeRows(olderRef.current, slid);
          setOlder(olderRef.current);
        }
      }
      viewRef.current = next;
      setView(next);
      setOlderCursor((current) => (current === undefined || olderRef.current.length === 0 ? next.olderCursor : current));
      setError(null);
    } catch (cause) {
      setError(errorText(cause));
    }
  }, [rpc, serverId, threadId]);

  const reload = useCoalescedLoader(load, 600);
  const live = view?.server.updates === "live";
  const working = isWorking(view?.thread);
  usePolling(reload, live ? LIVE_SAFETY_POLL_MS : working ? BUSY_POLL_MS : IDLE_POLL_MS);
  usePeersChanges((change) => {
    if (change.serverId === serverId && (change.threadId === threadId || change.threadId === null)) reload();
  });

  // The page shows the thread, so it is read; tell the peer like bb does.
  useEffect(() => {
    if (view === null) return;
    const { indicator, id, updatedAt } = view.thread;
    if (indicator !== "unread-success" && indicator !== "unread-error") return;
    const key = `${id}:${updatedAt}`;
    if (markedRead.current === key) return;
    markedRead.current = key;
    rpc.call("thread_mark_read", { serverId, threadId }).catch(() => undefined);
  }, [rpc, serverId, threadId, view]);

  // Model choices for this thread's project and provider.
  const projectId = view?.thread.projectId ?? null;
  const providerId = view?.thread.providerId ?? null;
  const hostId = view?.thread.hostId ?? null;
  useEffect(() => {
    if (projectId === null) return;
    let cancelled = false;
    rpc
      .call("execution_options", {
        serverId,
        projectId,
        ...(hostId === null ? {} : { hostId }),
        ...(providerId === null ? {} : { providerId }),
      })
      .then(
        (result) => {
          if (!cancelled) setOptions(result);
        },
        () => undefined,
      );
    return () => {
      cancelled = true;
    };
  }, [rpc, serverId, projectId, providerId, hostId]);

  const rows = useMemo(() => mergeRows(older, view?.rows ?? []), [older, view]);

  useEffect(() => {
    const last = rows.at(-1)?.id ?? null;
    if (last !== null && last !== lastRowId.current) {
      const first = lastRowId.current === null;
      lastRowId.current = last;
      const element = scroller.current;
      if (element !== null && (first || atBottom.current)) element.scrollTop = element.scrollHeight;
    }
  }, [rows]);

  const loadOlder = async () => {
    if (olderCursor === null || olderCursor === undefined || loadingOlder) return;
    setLoadingOlder(true);
    const element = scroller.current;
    const fromBottom = element === null ? 0 : element.scrollHeight - element.scrollTop;
    try {
      const page = await rpc.call("thread_older", { serverId, threadId, cursor: olderCursor });
      olderRef.current = mergeRows(page.rows, olderRef.current);
      setOlder(olderRef.current);
      setOlderCursor(page.olderCursor);
      requestAnimationFrame(() => {
        if (element !== null) element.scrollTop = element.scrollHeight - fromBottom;
      });
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setLoadingOlder(false);
    }
  };

  const toggleTurn = (row: TimelineRow) => {
    const key = turnKey(row);
    if (key === null || row.turn === null) return;
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
    const state = turns[key];
    if (state !== undefined && state.status !== "error") return;
    setTurns((current) => ({ ...current, [key]: { status: "loading" } }));
    const { turnId, sourceSeqStart, sourceSeqEnd } = row.turn;
    rpc.call("turn_details", { serverId, threadId, turnId, sourceSeqStart, sourceSeqEnd }).then(
      (result) => setTurns((current) => ({ ...current, [key]: { status: "ok", rows: result.rows } })),
      (cause) => setTurns((current) => ({ ...current, [key]: { status: "error", error: errorText(cause) } })),
    );
  };

  const canSend = !sending && (draft.trim() !== "" || attachments.files.length > 0);

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!canSend) return;
    setSending(true);
    setNotice(null);
    try {
      const { delivery } = await rpc.call("thread_send", {
        serverId,
        threadId,
        text: draft,
        ...(attachments.uploads.length === 0 ? {} : { attachments: attachments.uploads }),
        ...(model === "" ? {} : { model }),
      });
      setDraft("");
      attachments.clear();
      atBottom.current = true;
      if (delivery === "queued") setNotice("Queued: it will be sent when the current turn ends.");
      reload();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setSending(false);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void submit();
    }
  };

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(event.clipboardData.files);
    if (files.length > 0) {
      event.preventDefault();
      attachments.add(files);
    }
  };

  const stop = async () => {
    try {
      await rpc.call("thread_stop", { serverId, threadId });
      reload();
    } catch (cause) {
      setError(errorText(cause));
    }
  };

  const resolve = async (interaction: Interaction, resolution: Resolution) => {
    try {
      await rpc.call("interaction_resolve", { serverId, threadId, interactionId: interaction.id, resolution });
      reload();
    } catch (cause) {
      setError(errorText(cause));
    }
  };

  // Continue this thread as an ordinary thread here: the agent keeps running
  // on the peer; the local thread follows and drives it.
  const openHere = async () => {
    setOpening(true);
    try {
      const { threadId: localThreadId } = await rpc.call("thread_mirror", { serverId, threadId });
      nav.toThread(localThreadId);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setOpening(false);
    }
  };

  const onScroll = () => {
    const element = scroller.current;
    if (element === null) return;
    atBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 80;
  };

  const models = options?.models ?? [];
  const meta =
    view === null
      ? "Loading…"
      : [view.server.label, view.thread.projectName, view.thread.machineName, view.thread.providerId, view.thread.status]
          .filter(Boolean)
          .join(" · ");

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <header className="flex items-center gap-2 border-b border-border px-4 py-2">
        <span className="flex size-4 shrink-0 items-center justify-center">
          {view === null ? null : <ThreadStatusGlyph indicator={view.thread.indicator} size="compact" />}
        </span>
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-sm font-medium">{view?.thread.title ?? threadId}</h1>
          <p className="truncate text-xs text-muted-foreground">{meta}</p>
        </div>
        {view === null ? null : (
          <span
            className="hidden shrink-0 items-center gap-1 text-xs text-muted-foreground sm:flex"
            title={
              live
                ? "Updates arrive as they happen"
                : "The peer's change stream is unavailable; checking for changes every few seconds"
            }
          >
            <span className={cn("size-1.5 rounded-full", live ? "bg-emerald-500" : "bg-muted-foreground/50")} />
            {live ? "Live" : "Auto"}
          </span>
        )}
        {working ? (
          <Button variant="outline" size="sm" onClick={() => void stop()}>
            <Icon name="Square" className="size-3.5" />
            Stop
          </Button>
        ) : null}
        {view === null ? null : (
          <Button
            variant="outline"
            size="sm"
            disabled={opening}
            onClick={() => void openHere()}
            aria-label="Continue this thread as an ordinary thread here. It keeps running on the other computer."
          >
            <Icon name="MessageSquare" className="size-3.5" />
            <span className="hidden md:inline">{opening ? "Opening…" : "Open as thread"}</span>
          </Button>
        )}
        {view === null ? null : (
          <Button variant="ghost" size="sm" asChild>
            <a href={view.webUrl} target="_blank" rel="noreferrer" title={`Open on ${view.server.label}`}>
              <Icon name="ExternalLink" className="size-3.5" />
              <span className="hidden md:inline">Open on {view.server.label}</span>
            </a>
          </Button>
        )}
      </header>
      <div ref={scroller} onScroll={onScroll} className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto box-border flex w-full max-w-3xl flex-col gap-3 px-4 py-4">
          {olderCursor === null || olderCursor === undefined ? null : (
            <div className="flex justify-center">
              <Button variant="ghost" size="sm" disabled={loadingOlder} onClick={() => void loadOlder()}>
                <Icon name="ChevronUp" className="size-3.5" />
                {loadingOlder ? "Loading…" : "Load earlier messages"}
              </Button>
            </div>
          )}
          {error === null ? null : <Notice tone="error">{error}</Notice>}
          {view === null && error === null ? <Notice>Loading the conversation…</Notice> : null}
          {view?.thread.failure ? <Notice tone="error">{view.thread.failure}</Notice> : null}
          {rows.map((row) => {
            const key = turnKey(row);
            return (
              <TimelineRowView
                key={row.id}
                row={row}
                expanded={key !== null && expanded.has(key)}
                turn={key === null ? undefined : turns[key]}
                onToggleTurn={toggleTurn}
              />
            );
          })}
          {working ? (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Icon name="LoaderCircle" className="size-3.5 animate-spin" />
              Working…
            </div>
          ) : null}
        </div>
      </div>
      <form onSubmit={(event) => void submit(event)} className="border-t border-border px-4 py-3">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-2">
          {view === null ? null : (
            <InteractionCards
              interactions={view.interactions}
              webUrl={view.webUrl}
              serverLabel={view.server.label}
              onResolve={resolve}
            />
          )}
          {notice === null ? null : <p className="text-xs text-muted-foreground">{notice}</p>}
          <AttachmentChips files={attachments.files} onRemove={attachments.remove} />
          <div className="flex flex-col rounded-lg border border-input bg-background focus-within:ring-2 focus-within:ring-ring">
            <textarea
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={onKeyDown}
              onPaste={onPaste}
              rows={3}
              placeholder={view === null ? "Message" : `Message ${view.server.label}  (Ctrl/⌘+Enter to send)`}
              aria-label="Message"
              className="min-h-[3.5rem] resize-y bg-transparent px-3 py-2 text-sm outline-none"
            />
            <div className="flex items-center gap-1 px-1.5 pb-1.5">
              <AttachButton onFiles={attachments.add} disabled={sending} />
              {models.length === 0 ? null : (
                <select
                  value={model}
                  onChange={(event) => setModel(event.target.value)}
                  aria-label="Model for this message"
                  className={cn(fieldClass, "h-8 max-w-56 border-transparent bg-transparent py-0 text-xs")}
                >
                  <option value="">Model: current</option>
                  {models.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.displayName}
                    </option>
                  ))}
                </select>
              )}
              <span className="flex-1" />
              <Button type="submit" size="sm" disabled={!canSend}>
                <Icon name="ArrowUp" className="size-4" />
                {working ? "Queue" : "Send"}
              </Button>
            </div>
          </div>
        </div>
      </form>
    </div>
  );
}
