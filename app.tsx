// Linked Servers — frontend. A nav panel whose sidebar lists every linked
// server's threads, and a page that shows one remote thread's conversation
// with a box to send follow-ups, or a form to start a new remote thread.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent, KeyboardEvent, ReactNode } from "react";
import {
  Markdown,
  definePluginApp,
  experimental_ThreadStatusGlyph as ThreadStatusGlyph,
  useBbNavigate,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type {
  LinkedServer,
  RemoteProject,
  RemoteThread,
  TimelineRow,
  rpcContract,
} from "./contract";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

const PANEL_PATH = "linked";
const LIST_POLL_MS = 8_000;
const ACTIVE_POLL_MS = 2_500;
const IDLE_POLL_MS = 10_000;

type Route =
  | { kind: "home" }
  | { kind: "new"; serverId: string }
  | { kind: "thread"; serverId: string; threadId: string };

function parseRoute(subPath: string): Route {
  const parts = subPath
    .split("/")
    .filter((part) => part !== "")
    .map((part) => decodeURIComponent(part));
  const [serverId, second] = parts;
  if (serverId === undefined) return { kind: "home" };
  if (second === undefined || second === "new") return { kind: "new", serverId };
  return { kind: "thread", serverId, threadId: second };
}

function routePath(route: Route): string {
  if (route.kind === "home") return "";
  if (route.kind === "new") return `${encodeURIComponent(route.serverId)}/new`;
  return `${encodeURIComponent(route.serverId)}/${encodeURIComponent(route.threadId)}`;
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** Re-run `load` now and every `intervalMs` while the component is mounted. */
function usePolling(load: () => Promise<void>, intervalMs: number) {
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      if (stopped) return;
      if (typeof document === "undefined" || document.visibilityState !== "hidden") {
        await loadRef.current().catch(() => undefined);
      }
      if (!stopped) timer = setTimeout(tick, intervalMs);
    };
    void tick();
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [intervalMs]);
}

function relativeTime(epochMs: number): string {
  if (epochMs <= 0) return "";
  const seconds = Math.max(0, Math.round((Date.now() - epochMs) / 1000));
  if (seconds < 60) return "now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

function Notice({ children, tone = "muted" }: { children: ReactNode; tone?: "muted" | "error" }) {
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

// ---- Sidebar --------------------------------------------------------------

interface ServerThreads {
  server: LinkedServer;
  threads: RemoteThread[] | null;
  error: string | null;
}

function useLinkedThreads() {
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
  usePolling(load, LIST_POLL_MS);
  return { state, error, reload: load };
}

function ThreadRow({
  thread,
  selected,
  onOpen,
}: {
  thread: RemoteThread;
  selected: boolean;
  onOpen: () => void;
}) {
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
          <span className="block truncate">{thread.title}</span>
          {detail === "" ? null : (
            <span className="block truncate text-xs text-muted-foreground">{detail}</span>
          )}
        </span>
        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
          {relativeTime(thread.updatedAt)}
        </span>
      </button>
    </li>
  );
}

function LinkedSidebar({ subPath }: { subPath: string }) {
  const nav = useBbNavigate();
  const route = parseRoute(subPath);
  const { state, error, reload } = useLinkedThreads();
  const open = (next: Route) => nav.toPluginPanel(PANEL_PATH, { subPath: routePath(next) });
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center justify-between px-3 pb-1 pt-3">
        <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
          Linked servers
        </span>
        <Button
          variant="ghost"
          size="icon"
          className="size-6 text-muted-foreground"
          aria-label="Refresh"
          onClick={() => void reload()}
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
          <Notice>
            This machine has not joined another bb server yet. Open the overview for setup steps.
          </Notice>
        ) : (
          state.map(({ server, threads, error: serverError }) => (
            <section key={server.id} className="mt-2">
              <div className="flex items-center gap-1 px-2 py-1">
                <Icon name="Server" className="size-3.5 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate text-sm font-medium" title={server.url}>
                  {server.label}
                </span>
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
                      selected={
                        route.kind === "thread" &&
                        route.serverId === server.id &&
                        route.threadId === thread.id
                      }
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

// ---- Thread page ----------------------------------------------------------

type ThreadView = {
  server: LinkedServer;
  thread: RemoteThread;
  rows: TimelineRow[];
  webUrl: string;
};

function Row({ row }: { row: TimelineRow }) {
  if (row.kind === "user") {
    return (
      <div className="flex justify-end">
        <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl bg-muted px-4 py-2 text-sm">
          {row.text}
        </div>
      </div>
    );
  }
  if (row.kind === "assistant") {
    return row.text.trim() === "" ? null : <Markdown content={row.text} className="text-sm" />;
  }
  const isError = row.status === "error";
  const heading = (
    <span className={cn("flex items-center gap-1.5", isError && "text-destructive")}>
      <Icon
        name={row.kind === "turn" ? "Check" : row.kind === "work" ? "Wrench" : isError ? "TriangleAlert" : "Info"}
        className="size-3.5 shrink-0"
      />
      <span className="truncate">{row.title ?? row.kind}</span>
      {row.status !== null && row.status !== "completed" && !isError ? (
        <span className="text-muted-foreground">· {row.status}</span>
      ) : null}
    </span>
  );
  if (row.text.trim() === "") {
    return <div className="text-xs text-muted-foreground">{heading}</div>;
  }
  return (
    <details className="text-xs text-muted-foreground">
      <summary className="cursor-pointer select-none list-none">{heading}</summary>
      <pre className="mt-1 max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-card p-2 font-mono text-[11px] text-foreground">
        {row.text}
      </pre>
    </details>
  );
}

function ThreadPage({ serverId, threadId }: { serverId: string; threadId: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const [view, setView] = useState<ThreadView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const lastRowId = useRef<string | null>(null);

  useEffect(() => {
    setView(null);
    setError(null);
    lastRowId.current = null;
  }, [serverId, threadId]);

  const load = useCallback(async () => {
    try {
      const next = await rpc.call("thread_view", { serverId, threadId });
      setView(next);
      setError(null);
    } catch (cause) {
      setError(errorText(cause));
    }
  }, [rpc, serverId, threadId]);

  const busy = view?.thread.indicator === "runtime" || view?.thread.indicator === "queued-waiting";
  usePolling(load, busy ? ACTIVE_POLL_MS : IDLE_POLL_MS);

  useEffect(() => {
    const last = view?.rows.at(-1)?.id ?? null;
    if (last !== null && last !== lastRowId.current) {
      lastRowId.current = last;
      bottomRef.current?.scrollIntoView({ block: "end" });
    }
  }, [view]);

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    const text = draft.trim();
    if (text === "" || sending) return;
    setSending(true);
    try {
      await rpc.call("thread_send", { serverId, threadId, text });
      setDraft("");
      await load();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setSending(false);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) void submit();
  };

  const stop = async () => {
    try {
      await rpc.call("thread_stop", { serverId, threadId });
      await load();
    } catch (cause) {
      setError(errorText(cause));
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <header className="flex items-center gap-2 border-b border-border px-4 py-2">
        {view === null ? null : (
          <span className="flex size-4 items-center justify-center">
            <ThreadStatusGlyph indicator={view.thread.indicator} />
          </span>
        )}
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-sm font-medium">{view?.thread.title ?? threadId}</h1>
          <p className="truncate text-xs text-muted-foreground">
            {view === null
              ? "Loading…"
              : [
                  view.server.label,
                  view.thread.projectName,
                  view.thread.machineName,
                  view.thread.providerId,
                  view.thread.status,
                ]
                  .filter(Boolean)
                  .join(" · ")}
          </p>
        </div>
        {busy ? (
          <Button variant="outline" size="sm" onClick={() => void stop()}>
            <Icon name="Square" className="size-3.5" />
            Stop
          </Button>
        ) : null}
        {view === null ? null : (
          <Button variant="ghost" size="sm" asChild>
            <a href={view.webUrl} target="_blank" rel="noreferrer">
              <Icon name="ExternalLink" className="size-3.5" />
              Open on {view.server.label}
            </a>
          </Button>
        )}
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto box-border flex w-full max-w-3xl flex-col gap-4 px-4 py-4">
          {error === null ? null : <Notice tone="error">{error}</Notice>}
          {view === null && error === null ? <Notice>Loading the conversation…</Notice> : null}
          {view?.thread.failure ? <Notice tone="error">{view.thread.failure}</Notice> : null}
          {view?.rows.map((row) => <Row key={row.id} row={row} />)}
          <div ref={bottomRef} />
        </div>
      </div>
      <form onSubmit={(event) => void submit(event)} className="border-t border-border px-4 py-3">
        <div className="mx-auto flex w-full max-w-3xl items-end gap-2">
          <textarea
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={onKeyDown}
            rows={3}
            placeholder={view === null ? "Message" : `Message ${view.server.label} (Ctrl/⌘+Enter to send)`}
            aria-label="Message"
            className="min-h-[3.5rem] flex-1 resize-y rounded-md border border-input bg-background px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
          <Button type="submit" disabled={sending || draft.trim() === ""}>
            <Icon name="ArrowUp" className="size-4" />
            Send
          </Button>
        </div>
      </form>
    </div>
  );
}

// ---- New thread page ------------------------------------------------------

function NewThreadPage({ serverId }: { serverId: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const nav = useBbNavigate();
  const [projects, setProjects] = useState<RemoteProject[] | null>(null);
  const [projectId, setProjectId] = useState("");
  const [prompt, setPrompt] = useState("");
  const [title, setTitle] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setProjects(null);
    rpc.call("projects_list", { serverId }).then(
      (result) => {
        if (cancelled) return;
        setProjects(result.projects);
        setProjectId((current) => current || result.projects[0]?.id || "");
      },
      (cause) => {
        if (!cancelled) setError(errorText(cause));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [rpc, serverId]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (pending || projectId === "" || prompt.trim() === "") return;
    setPending(true);
    try {
      const { threadId } = await rpc.call("thread_spawn", {
        serverId,
        projectId,
        prompt,
        ...(title.trim() === "" ? {} : { title: title.trim() }),
      });
      nav.toPluginPanel(PANEL_PATH, { subPath: routePath({ kind: "thread", serverId, threadId }) });
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setPending(false);
    }
  };

  const selected = useMemo(() => projects?.find((project) => project.id === projectId), [projects, projectId]);

  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto">
      <form onSubmit={(event) => void submit(event)} className="mx-auto box-border flex w-full max-w-2xl flex-col gap-3 px-4 py-6">
        <h1 className="text-base font-medium">New thread on a linked server</h1>
        {error === null ? null : <Notice tone="error">{error}</Notice>}
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-muted-foreground">Project</span>
          <select
            value={projectId}
            onChange={(event) => setProjectId(event.target.value)}
            disabled={projects === null}
            className="rounded-md border border-input bg-background px-3 py-2 text-sm"
          >
            {projects === null ? <option>Loading…</option> : null}
            {projects?.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
                {project.machines.length > 0 ? ` — ${project.machines.join(", ")}` : ""}
              </option>
            ))}
          </select>
          {selected === undefined || selected.machines.length === 0 ? null : (
            <span className="text-xs text-muted-foreground">Runs on {selected.machines.join(", ")} with the project's defaults.</span>
          )}
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-muted-foreground">Title (optional)</span>
          <input
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            className="rounded-md border border-input bg-background px-3 py-2 text-sm"
          />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-muted-foreground">Prompt</span>
          <textarea
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
            rows={8}
            className="resize-y rounded-md border border-input bg-background px-3 py-2 text-sm"
          />
        </label>
        <div>
          <Button type="submit" disabled={pending || projectId === "" || prompt.trim() === ""}>
            <Icon name="ArrowUp" className="size-4" />
            Start thread
          </Button>
        </div>
      </form>
    </div>
  );
}

// ---- Overview -------------------------------------------------------------

function HomePage() {
  const rpc = useRpc<typeof rpcContract>();
  const [servers, setServers] = useState<LinkedServer[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    rpc.call("servers_list", null).then(
      (result) => setServers(result.servers),
      (cause) => setError(errorText(cause)),
    );
  }, [rpc]);
  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto box-border flex w-full max-w-2xl flex-col gap-4 px-4 py-6 text-sm">
        <h1 className="text-base font-medium">Linked servers</h1>
        <p className="text-muted-foreground">
          Threads of other bb servers this machine has joined. Pick one in the sidebar to read it and send
          follow-ups, or use + to start a thread there.
        </p>
        {error === null ? null : <Notice tone="error">{error}</Notice>}
        {servers === null ? null : servers.length === 0 ? (
          <Notice>
            No linked servers yet. On the other bb, run <code>bb machine create --provider manual</code> and run
            the printed command on this computer. Do the same in the other direction to see this server's threads
            from there.
          </Notice>
        ) : (
          <ul className="divide-y divide-border rounded-lg border border-border">
            {servers.map((server) => (
              <li key={server.id} className="flex items-center gap-2 px-3 py-2">
                <Icon name="Server" className="size-4 text-muted-foreground" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{server.label}</span>
                  <span className="block truncate text-xs text-muted-foreground">{server.url}</span>
                </span>
                <span className={cn("text-xs", server.ok ? "text-muted-foreground" : "text-destructive")}>
                  {server.ok ? "connected" : server.error}
                </span>
              </li>
            ))}
          </ul>
        )}
        <p className="text-xs text-muted-foreground">
          Agents can do the same with <code>bb linked</code> (servers, threads, show, tell, spawn, wait, stop).
        </p>
      </div>
    </div>
  );
}

function LinkedPage({ subPath }: { subPath: string }) {
  const route = parseRoute(subPath);
  if (route.kind === "thread") return <ThreadPage serverId={route.serverId} threadId={route.threadId} />;
  if (route.kind === "new") return <NewThreadPage serverId={route.serverId} />;
  return <HomePage />;
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "linked-servers",
    title: "Linked servers",
    icon: "Server",
    path: PANEL_PATH,
    component: LinkedPage,
    experimental_sidebar: LinkedSidebar,
  });
});
