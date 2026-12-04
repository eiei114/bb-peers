// Settings → Plugins → Peers Plugin Sync: each connected computer against this one,
// what syncing would do there, and the sync running now or the last one.
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { z } from "zod";
import type { jobItemSchema, machineSchema, planItemSchema, rpcContract } from "@/contract";
import { Button } from "@/components/ui/button";
import { SettingsBadge, SettingsList, SettingsListItem, SettingsListMessage } from "@/components/ui/settings-section";
import { fill, LABELS, language, useLanguage } from "@/lib/i18n";
import type { Action, Note } from "@/lib/plan";
import { SYNC_CHANGED } from "@/lib/signal";
import { cn } from "@/lib/utils";

type Machine = z.infer<typeof machineSchema>;
type PlanItem = z.infer<typeof planItemSchema>;
type JobItem = z.infer<typeof jobItemSchema>;

/** While a sync runs, how often the page asks again in case a signal was missed. */
const RUNNING_POLL_MS = 3_000;

function actionLabel(action: Action): string {
  switch (action) {
    case "same":
      return LABELS.actionSame;
    case "install":
      return LABELS.actionInstall;
    case "update":
      return LABELS.actionUpdate;
    case "enable":
      return LABELS.actionEnable;
    case "disable":
      return LABELS.actionDisable;
    case "replace":
      return LABELS.actionReplace;
    case "remote-only":
      return LABELS.actionRemoteOnly;
    case "skip":
      return LABELS.actionSkip;
  }
}

function noteLabel(note: Note | null): string | undefined {
  switch (note) {
    case "excluded":
      return LABELS.noteExcluded;
    case "other-source":
      return LABELS.noteOtherSource;
    case "managed-there":
      return LABELS.noteManagedThere;
    case "folder-there":
      return LABELS.noteFolderThere;
    case "self":
      return LABELS.noteSelf;
    default:
      return undefined;
  }
}

function stateLabel(state: JobItem["state"]): string {
  switch (state) {
    case "pending":
      return LABELS.pending;
    case "running":
      return LABELS.running;
    case "done":
      return LABELS.done;
    case "failed":
      return LABELS.failed;
    case "skipped":
      return LABELS.skipped;
  }
}

/** Whether syncing (without Replace) changes something for this item. */
function syncs(item: PlanItem): boolean {
  return item.action === "install" || item.action === "update" || item.action === "enable" || item.action === "disable";
}

function formatTime(at: number): string {
  try {
    return new Intl.DateTimeFormat(language(), { dateStyle: "short", timeStyle: "short" }).format(at);
  } catch {
    return new Date(at).toLocaleString();
  }
}

function ActionBadge({ action }: { action: Action }) {
  const attention = action === "install" || action === "update" || action === "enable" || action === "disable" || action === "replace";
  if (!attention) return <SettingsBadge>{actionLabel(action)}</SettingsBadge>;
  return (
    <span className="shrink-0 rounded-sm border border-primary/40 bg-primary/10 px-1.5 py-0.5 text-2xs leading-none text-foreground">
      {actionLabel(action)}
    </span>
  );
}

function StateText({ state }: { state: JobItem["state"] }) {
  return (
    <span
      className={cn(
        "text-xs",
        state === "failed" ? "text-destructive-text" : state === "done" ? "text-foreground" : "text-subtle-foreground",
      )}
    >
      {stateLabel(state)}
    </span>
  );
}

function InstallCommand({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="mt-1.5 flex items-start gap-2">
      <code className="min-w-0 flex-1 rounded-sm bg-muted/50 px-2 py-1 font-mono text-2xs break-all text-foreground">{command}</code>
      <Button
        size="sm"
        variant="outline"
        onClick={() => {
          void navigator.clipboard.writeText(command).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          });
        }}
      >
        {copied ? LABELS.copied : LABELS.copy}
      </Button>
    </div>
  );
}

interface MachineCardProps {
  machine: Machine;
  jobItems: ReadonlyMap<string, JobItem>;
  busy: boolean;
  installCommand: string;
  onSync: (serverId: string, pluginIds?: string[], replace?: string[]) => void;
}

function MachineCard({ machine, jobItems, busy, installCommand, onSync }: MachineCardProps) {
  const [showSame, setShowSame] = useState(false);
  const toSync = machine.items.filter(syncs);
  const quiet = machine.items.filter((item) => !syncs(item) && item.action !== "replace");
  const job = (item: PlanItem) => jobItems.get(`${machine.serverId}\n${item.pluginId}`);
  const visible = machine.items.filter((item) => showSame || syncs(item) || item.action === "replace" || job(item) !== undefined);

  let summary: ReactNode;
  if (machine.state === "missing") {
    summary = (
      <>
        {LABELS.missing}
        <InstallCommand command={installCommand} />
      </>
    );
  } else if (machine.state === "outdated") {
    summary = fill(LABELS.outdated, { message: machine.message ?? "" });
  } else if (machine.state === "offline") {
    summary = fill(LABELS.offline, { message: machine.message ?? "" });
  }

  return (
    <SettingsList title={machine.label}>
      {machine.state !== "ready" ? (
        <SettingsListMessage tone={machine.state === "missing" ? "muted" : "error"}>{summary}</SettingsListMessage>
      ) : (
        <>
          <SettingsListItem
            title={toSync.length > 0 ? fill(LABELS.toSync, { n: toSync.length }) : LABELS.inLine}
            meta={[machine.version !== null ? `Peers Plugin Sync ${machine.version}` : null]}
            error={machine.npmOk === false ? LABELS.noNpm : undefined}
            control={
              toSync.length > 0 ? (
                <Button size="sm" disabled={busy} onClick={() => onSync(machine.serverId)}>
                  {LABELS.sync}
                </Button>
              ) : undefined
            }
          />
          {visible.map((item) => {
            const entry = job(item);
            const replaceable = item.action === "replace" || entry?.replaceable === true;
            const meta = [
              item.local !== null
                ? `${fill(LABELS.here, { version: item.local.version })}${item.local.kind === "path" ? ` (${LABELS.folder})` : ""}`
                : null,
              item.remote !== null ? fill(LABELS.there, { version: item.remote.version }) : null,
              item.remote !== null && !item.remote.enabled ? LABELS.off : null,
            ];
            return (
              <SettingsListItem
                key={item.pluginId}
                title={item.name}
                meta={meta}
                badge={<ActionBadge action={item.action} />}
                description={noteLabel(item.note)}
                error={entry?.state === "failed" ? (entry.message ?? LABELS.failed) : undefined}
                control={
                  entry !== undefined && entry.state !== "failed" ? (
                    <StateText state={entry.state} />
                  ) : replaceable ? (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => {
                        const question = fill(LABELS.replaceConfirm, { name: item.name, machine: machine.label });
                        if (window.confirm(question)) onSync(machine.serverId, [item.pluginId], [item.pluginId]);
                      }}
                    >
                      {LABELS.replace}
                    </Button>
                  ) : entry !== undefined ? (
                    <StateText state={entry.state} />
                  ) : undefined
                }
              />
            );
          })}
          {quiet.length > 0 ? (
            <div role="listitem" className="pt-2">
              <button
                type="button"
                className="text-xs text-muted-foreground hover:text-foreground"
                onClick={() => setShowSame((value) => !value)}
              >
                {showSame ? LABELS.hideSame : fill(LABELS.showSame, { n: quiet.length })}
              </button>
            </div>
          ) : null}
        </>
      )}
    </SettingsList>
  );
}

export function SyncSection() {
  useLanguage();
  const rpc = useRpc<typeof rpcContract>();
  type Status = Awaited<ReturnType<typeof rpc.call<"status">>>;
  const [status, setStatus] = useState<Status | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(
    (refresh: boolean) => {
      setLoading(true);
      rpc
        .call("status", { refresh })
        .then(
          (next) => {
            setStatus(next);
            setError(null);
          },
          (cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)),
        )
        .finally(() => setLoading(false));
    },
    [rpc],
  );

  useEffect(() => load(false), [load]);
  useRealtime(SYNC_CHANGED, () => load(false));
  const job = status?.job ?? null;
  const running = job?.state === "running";
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => load(false), RUNNING_POLL_MS);
    return () => clearInterval(timer);
  }, [running, load]);

  const sync = useCallback(
    (serverId: string | null, pluginIds?: string[], replace?: string[]) => {
      rpc
        .call("sync", { serverId, pluginIds: pluginIds ?? null, replace: replace ?? [] })
        .then(
          () => load(false),
          (cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)),
        );
    },
    [rpc, load],
  );

  const jobItems = useMemo(() => {
    const map = new Map<string, JobItem>();
    for (const item of job?.items ?? []) map.set(`${item.serverId}\n${item.pluginId}`, item);
    return map;
  }, [job]);

  const anyToSync = (status?.machines ?? []).some((machine) => machine.state === "ready" && machine.items.some(syncs));
  let jobLine: string | null = null;
  if (running) jobLine = LABELS.syncing;
  else if (job !== null && job.finishedAt !== null) {
    const when = `${formatTime(job.finishedAt)}${job.trigger === "auto" ? ` (${LABELS.automatic})` : ""}`;
    jobLine = fill(job.state === "failed" || job.errors.length > 0 ? LABELS.lastSyncFailed : LABELS.lastSync, { time: when });
  }

  return (
    <div className="space-y-6">
      <SettingsList title={LABELS.sectionTitle} description={LABELS.sectionDescription}>
        <SettingsListItem
          title={status === null ? LABELS.checking : status.autoSync ? LABELS.autoOn : LABELS.autoOff}
          meta={[jobLine]}
          control={
            <>
              <Button size="sm" variant="ghost" disabled={loading} onClick={() => load(true)}>
                {LABELS.checkAgain}
              </Button>
              <Button size="sm" disabled={running || !anyToSync} onClick={() => sync(null)}>
                {LABELS.syncAll}
              </Button>
            </>
          }
        />
        {error !== null ? <SettingsListMessage tone="error">{fill(LABELS.checkFailed, { error })}</SettingsListMessage> : null}
        {(job?.errors ?? []).map((entry) => (
          <SettingsListMessage key={`${entry.serverId}:${entry.message}`} tone="error">
            {entry.label}: {entry.message}
          </SettingsListMessage>
        ))}
        {job !== null && !running && job.trigger === "manual" && job.items.length === 0 && job.errors.length === 0 ? (
          <SettingsListMessage>{LABELS.nothingToSync}</SettingsListMessage>
        ) : null}
        {status !== null && !status.peers ? <SettingsListMessage>{LABELS.noPeers}</SettingsListMessage> : null}
        {status !== null && status.peers && status.machines.length === 0 ? (
          <SettingsListMessage>{LABELS.noMachines}</SettingsListMessage>
        ) : null}
      </SettingsList>
      {(status?.machines ?? []).map((machine) => (
        <MachineCard
          key={machine.serverId}
          machine={machine}
          jobItems={jobItems}
          busy={running}
          installCommand={status?.installCommand ?? ""}
          onSync={(serverId, pluginIds, replace) => sync(serverId, pluginIds, replace)}
        />
      ))}
    </div>
  );
}
