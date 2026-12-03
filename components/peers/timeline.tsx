// Rendering of a remote thread's timeline rows: messages, tool and command
// work, file diffs, and turn summaries that expand into their steps.
import { useState } from "react";
import type { ReactNode } from "react";
import { Markdown, experimental_Diff as Diff } from "@get-bb/plugin-sdk/app";
import type { TimelineRow } from "@/contract";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

export type TurnState =
  | { status: "loading" }
  | { status: "error"; error: string }
  | { status: "ok"; rows: TimelineRow[] };

export function turnKey(row: TimelineRow): string | null {
  return row.turn === null ? null : `${row.turn.turnId}:${row.turn.sourceSeqStart}:${row.turn.sourceSeqEnd}`;
}

function Disclosure({
  heading,
  children,
  defaultOpen = false,
  tone,
}: {
  heading: ReactNode;
  children?: ReactNode;
  defaultOpen?: boolean;
  tone?: "error";
}) {
  const [open, setOpen] = useState(defaultOpen);
  const expandable = children !== undefined && children !== null && children !== false;
  return (
    <div className={cn("text-xs", tone === "error" ? "text-destructive" : "text-muted-foreground")}>
      <button
        type="button"
        disabled={!expandable}
        onClick={() => setOpen((value) => !value)}
        aria-expanded={expandable ? open : undefined}
        className={cn(
          "flex w-full min-w-0 items-center gap-1.5 rounded px-1 py-0.5 text-left",
          expandable ? "cursor-pointer hover:bg-accent/50 hover:text-foreground" : "cursor-default",
        )}
      >
        <Icon
          name="ChevronRight"
          className={cn("size-3 shrink-0 transition-transform", open && "rotate-90", !expandable && "opacity-0")}
        />
        {heading}
      </button>
      {open && expandable ? <div className="mt-1 pl-5">{children}</div> : null}
    </div>
  );
}

function Pre({ children }: { children: string }) {
  return (
    <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-card p-2 font-mono text-[11px] leading-relaxed text-foreground">
      {children}
    </pre>
  );
}

function StatusText({ status }: { status: string | null }) {
  if (status === null || status === "completed" || status === "success" || status === "resolved") return null;
  const tone =
    status === "error" || status === "failed" || status === "denied"
      ? "text-destructive"
      : status.startsWith("waiting")
        ? "text-amber-600 dark:text-amber-400"
        : "text-muted-foreground";
  return <span className={cn("shrink-0", tone)}>· {status}</span>;
}

function workIcon(workKind: string | null): string {
  switch (workKind) {
    case "command":
      return "SquareTerminal";
    case "file-change":
      return "FilePen";
    case "file-read":
      return "FileText";
    case "search":
      return "Search";
    case "web-search":
    case "web-fetch":
      return "Globe";
    case "question":
      return "MessageCircleQuestion";
    case "approval":
      return "ShieldCheck";
    default:
      return "Wrench";
  }
}

function WorkRow({ row }: { row: TimelineRow }) {
  const failed = row.status === "error" || row.status === "failed" || (row.exitCode !== null && row.exitCode !== 0);
  if (row.workKind === "command") {
    return (
      <Disclosure
        tone={failed ? "error" : undefined}
        heading={
          <>
            <Icon name={workIcon(row.workKind)} className="size-3.5 shrink-0" />
            <span className="min-w-0 truncate font-mono">{row.command ?? row.title ?? "command"}</span>
            {row.exitCode !== null && row.exitCode !== 0 ? (
              <span className="shrink-0">· exit {row.exitCode}</span>
            ) : null}
            <StatusText status={row.status} />
          </>
        }
      >
        {row.title !== null && row.title !== "Command" ? <p className="mb-1">{row.title}</p> : null}
        {row.text.trim() === "" ? null : <Pre>{row.text}</Pre>}
      </Disclosure>
    );
  }
  if (row.diff !== null) {
    const { diff } = row;
    return (
      <Disclosure
        heading={
          <>
            <Icon name={workIcon(row.workKind)} className="size-3.5 shrink-0" />
            <span className="min-w-0 truncate">{row.title}</span>
            <span className="shrink-0 tabular-nums text-emerald-600 dark:text-emerald-400">+{diff.added}</span>
            <span className="shrink-0 tabular-nums text-red-600 dark:text-red-400">−{diff.removed}</span>
            <StatusText status={row.status} />
          </>
        }
      >
        {diff.patch.trim() === "" ? (
          <p>No patch was recorded for this change.</p>
        ) : (
          <div className="overflow-hidden rounded-md border border-border text-foreground">
            <Diff patch={diff.patch} path={diff.path} overflow="wrap" />
          </div>
        )}
        {row.text.trim() === "" ? null : <Pre>{row.text}</Pre>}
      </Disclosure>
    );
  }
  return (
    <Disclosure
      tone={failed ? "error" : undefined}
      heading={
        <>
          <Icon name={workIcon(row.workKind)} className="size-3.5 shrink-0" />
          <span className="min-w-0 truncate">{row.title ?? row.workKind ?? "work"}</span>
          <StatusText status={row.status} />
        </>
      }
    >
      {row.text.trim() === "" ? null : <Pre>{row.text}</Pre>}
    </Disclosure>
  );
}

export function TimelineRowView({
  row,
  turn,
  onToggleTurn,
  expanded,
}: {
  row: TimelineRow;
  turn?: TurnState;
  expanded?: boolean;
  onToggleTurn?: (row: TimelineRow) => void;
}) {
  if (row.kind === "user") {
    return (
      <div className="flex flex-col items-end gap-1">
        {row.text.trim() === "" ? null : (
          <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl bg-muted px-4 py-2 text-sm">
            {row.text}
          </div>
        )}
        {row.attachments.length === 0 ? null : (
          <div className="flex max-w-[85%] flex-wrap justify-end gap-1">
            {row.attachments.map((name, index) => (
              <span
                key={`${name}-${index}`}
                className="flex items-center gap-1 rounded-md border border-border px-1.5 py-0.5 text-xs text-muted-foreground"
              >
                <Icon name="Paperclip" className="size-3" />
                {name.split(/[\\/]/u).at(-1)}
              </span>
            ))}
          </div>
        )}
      </div>
    );
  }
  if (row.kind === "assistant") {
    return row.text.trim() === "" ? null : <Markdown content={row.text} className="text-sm" />;
  }
  if (row.kind === "work") return <WorkRow row={row} />;
  if (row.kind === "turn") {
    const canExpand = row.turn !== null && row.turn.summaryCount > 0 && onToggleTurn !== undefined;
    return (
      <div className="text-xs text-muted-foreground">
        <button
          type="button"
          disabled={!canExpand}
          aria-expanded={canExpand ? expanded === true : undefined}
          onClick={() => onToggleTurn?.(row)}
          className={cn(
            "flex items-center gap-1.5 rounded px-1 py-0.5",
            canExpand ? "cursor-pointer hover:bg-accent/50 hover:text-foreground" : "cursor-default",
          )}
        >
          <Icon
            name="ChevronRight"
            className={cn("size-3 transition-transform", expanded === true && "rotate-90", !canExpand && "opacity-0")}
          />
          <Icon name="ListChecks" className="size-3.5" />
          <span>{row.title ?? "Worked"}</span>
          <StatusText status={row.status} />
        </button>
        {expanded === true && turn !== undefined ? (
          <div className="ml-2.5 mt-1 flex flex-col gap-1.5 border-l border-border pl-3">
            {turn.status === "loading" ? <span>Loading the steps…</span> : null}
            {turn.status === "error" ? <span className="text-destructive">{turn.error}</span> : null}
            {turn.status === "ok"
              ? turn.rows.map((child) => <TimelineRowView key={child.id} row={child} />)
              : null}
          </div>
        ) : null}
      </div>
    );
  }
  // system
  const isError = row.status === "error";
  return (
    <Disclosure
      tone={isError ? "error" : undefined}
      heading={
        <>
          <Icon name={isError ? "TriangleAlert" : "Info"} className="size-3.5 shrink-0" />
          <span className="min-w-0 truncate">{row.title ?? "System"}</span>
          {isError ? null : <StatusText status={row.status} />}
        </>
      }
    >
      {row.text.trim() === "" ? null : <Pre>{row.text}</Pre>}
    </Disclosure>
  );
}
