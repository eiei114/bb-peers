// Small pieces the Peers pages share: loaders that follow the server's
// change signal, labels in the browser's language, and plain building blocks.
import { useCallback, useEffect, useRef } from "react";
import type { ReactNode } from "react";
import { useRealtime } from "@get-bb/plugin-sdk/app";
import { PEERS_CHANGED, type PeersChange } from "@/lib/signal";
import { cn } from "@/lib/utils";

export const PANEL_PATH = "peers";

const japanese = typeof navigator !== "undefined" && navigator.language.toLowerCase().startsWith("ja");

/** The English or Japanese text, by the browser's language. */
export function t(english: string, japaneseText: string): string {
  return japanese ? japaneseText : english;
}

export function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function relativeTime(epochMs: number): string {
  if (epochMs <= 0) return "";
  const seconds = Math.max(0, Math.round((Date.now() - epochMs) / 1000));
  if (seconds < 60) return t("now", "今");
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

/**
 * Wrap a loader so overlapping calls collapse: a call made while one is in
 * flight runs once more after it, and calls closer than `minGapMs` wait.
 */
export function useCoalescedLoader(load: () => Promise<void>, minGapMs = 0) {
  const loadRef = useRef(load);
  loadRef.current = load;
  const state = useRef({ running: false, again: false, last: 0, timer: null as ReturnType<typeof setTimeout> | null });
  useEffect(
    () => () => {
      if (state.current.timer !== null) clearTimeout(state.current.timer);
      state.current.timer = null;
    },
    [],
  );
  return useCallback(() => {
    const current = state.current;
    if (current.running || current.timer !== null) {
      current.again = true;
      return;
    }
    const start = () => {
      current.timer = null;
      current.running = true;
      current.again = false;
      current.last = Date.now();
      void loadRef
        .current()
        .catch(() => undefined)
        .finally(() => {
          current.running = false;
          if (current.again) {
            current.again = false;
            const wait = Math.max(0, minGapMs - (Date.now() - current.last));
            current.timer = setTimeout(start, wait);
          }
        });
    };
    const wait = Math.max(0, minGapMs - (Date.now() - current.last));
    if (wait === 0) start();
    else current.timer = setTimeout(start, wait);
  }, [minGapMs]);
}

/** Run `tick` now and then every `intervalMs` while the page is visible. */
export function usePolling(tick: () => void, intervalMs: number | null) {
  const tickRef = useRef(tick);
  tickRef.current = tick;
  useEffect(() => {
    tickRef.current();
  }, []);
  useEffect(() => {
    if (intervalMs === null) return;
    const timer = setInterval(() => {
      if (typeof document === "undefined" || document.visibilityState !== "hidden") tickRef.current();
    }, intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
}

/** Call `handler` for each change signal from the Peers server side. */
export function usePeersChanges(handler: (change: PeersChange) => void) {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;
  useRealtime(PEERS_CHANGED, (payload) => {
    if (payload === null || typeof payload !== "object") return;
    const { serverId, threadId } = payload as Partial<PeersChange>;
    if (typeof serverId !== "string") return;
    handlerRef.current({ serverId, threadId: typeof threadId === "string" ? threadId : null });
  });
}

export function Notice({ children, tone = "muted" }: { children: ReactNode; tone?: "muted" | "error" }) {
  return (
    <div
      role={tone === "error" ? "alert" : "status"}
      className={cn(
        "rounded-lg border border-dashed px-3 py-3 text-sm",
        tone === "error" ? "border-destructive/50 text-destructive" : "border-border text-muted-foreground",
      )}
    >
      {children}
    </div>
  );
}

export const fieldClass =
  "rounded-md border border-input bg-background px-2.5 py-1.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50";
