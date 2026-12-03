// Small pieces the Peers pages share: routing, loaders that follow the
// server's change signal, attachments, and plain building blocks.
import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useRealtime } from "@get-bb/plugin-sdk/app";
import type { AttachmentUpload } from "@/contract";
import { PEERS_CHANGED, type PeersChange } from "@/lib/signal";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

export const PANEL_PATH = "peers";
const MAX_FILE_BYTES = 25 * 1024 * 1024;

export type Route =
  | { kind: "home" }
  | { kind: "new"; serverId: string }
  | { kind: "thread"; serverId: string; threadId: string };

export function parseRoute(subPath: string): Route {
  const parts = subPath
    .split("/")
    .filter((part) => part !== "")
    .map((part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return part;
      }
    });
  const [serverId, second] = parts;
  if (serverId === undefined) return { kind: "home" };
  if (second === undefined || second === "new") return { kind: "new", serverId };
  return { kind: "thread", serverId, threadId: second };
}

export function routePath(route: Route): string {
  if (route.kind === "home") return "";
  if (route.kind === "new") return `${encodeURIComponent(route.serverId)}/new`;
  return `${encodeURIComponent(route.serverId)}/${encodeURIComponent(route.threadId)}`;
}

export function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function relativeTime(epochMs: number): string {
  if (epochMs <= 0) return "";
  const seconds = Math.max(0, Math.round((Date.now() - epochMs) / 1000));
  if (seconds < 60) return "now";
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

// ---- Attachments -------------------------------------------------------------

export interface PendingFile extends AttachmentUpload {
  key: string;
  sizeBytes: number;
}

function readFile(file: File): Promise<PendingFile> {
  return new Promise((resolve, reject) => {
    if (file.size > MAX_FILE_BYTES) {
      reject(new Error(`${file.name} is larger than 25 MB`));
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error(`Could not read ${file.name}`));
    reader.onload = () => {
      const url = String(reader.result ?? "");
      const comma = url.indexOf(",");
      resolve({
        key: `${file.name}-${file.size}-${file.lastModified}-${Math.random().toString(36).slice(2, 8)}`,
        name: file.name || "pasted-file",
        mimeType: file.type || "application/octet-stream",
        dataBase64: comma === -1 ? "" : url.slice(comma + 1),
        sizeBytes: file.size,
      });
    };
    reader.readAsDataURL(file);
  });
}

/** Files picked or pasted into a composer, read into memory until sent. */
export function useAttachments(onError: (message: string) => void) {
  const [files, setFiles] = useState<PendingFile[]>([]);
  const add = useCallback(
    (list: FileList | File[] | null) => {
      if (list === null) return;
      const picked = Array.from(list);
      if (picked.length === 0) return;
      Promise.all(picked.map(readFile)).then(
        (read) => setFiles((current) => [...current, ...read].slice(0, 10)),
        (cause) => onError(errorText(cause)),
      );
    },
    [onError],
  );
  const remove = useCallback((key: string) => setFiles((current) => current.filter((file) => file.key !== key)), []);
  const clear = useCallback(() => setFiles([]), []);
  const uploads = files.map(({ name, mimeType, dataBase64 }) => ({ name, mimeType, dataBase64 }));
  return { files, uploads, add, remove, clear };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function AttachmentChips({ files, onRemove }: { files: PendingFile[]; onRemove: (key: string) => void }) {
  if (files.length === 0) return null;
  return (
    <ul className="flex flex-wrap gap-1.5">
      {files.map((file) => (
        <li
          key={file.key}
          className="flex max-w-60 items-center gap-1 rounded-md border border-border bg-muted/50 py-0.5 pl-2 pr-0.5 text-xs"
        >
          <Icon name={file.mimeType.startsWith("image/") ? "Image" : "Paperclip"} className="size-3.5 shrink-0" />
          <span className="min-w-0 truncate" title={file.name}>
            {file.name}
          </span>
          <span className="shrink-0 text-muted-foreground">{formatBytes(file.sizeBytes)}</span>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-5"
            aria-label={`Remove ${file.name}`}
            onClick={() => onRemove(file.key)}
          >
            <Icon name="X" className="size-3" />
          </Button>
        </li>
      ))}
    </ul>
  );
}

export function AttachButton({ onFiles, disabled }: { onFiles: (files: FileList | null) => void; disabled?: boolean }) {
  const input = useRef<HTMLInputElement | null>(null);
  return (
    <>
      <input
        ref={input}
        type="file"
        multiple
        className="hidden"
        onChange={(event) => {
          onFiles(event.target.files);
          event.target.value = "";
        }}
      />
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="size-8 text-muted-foreground"
        aria-label="Attach files"
        disabled={disabled}
        onClick={() => input.current?.click()}
      >
        <Icon name="Paperclip" className="size-4" />
      </Button>
    </>
  );
}
