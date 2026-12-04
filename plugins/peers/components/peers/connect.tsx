// Connecting another computer in a few clicks: make an invite code here, or
// paste one made on the other computer.
import { useCallback, useEffect, useRef, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { DisconnectJob, Invite, InviteStatus, JoinCheck, JoinJob, PeerServer, rpcContract } from "@/contract";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { Notice, errorText, fieldClass, t } from "./shared";

const STATUS_POLL_MS = 2_000;
const JOB_POLL_MS = 1_500;

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

/** Call `tick` every `ms` while `active`, and once right away. */
function useEvery(tick: () => void, ms: number, active: boolean) {
  const ref = useRef(tick);
  ref.current = tick;
  useEffect(() => {
    if (!active) return;
    ref.current();
    const timer = setInterval(() => ref.current(), ms);
    return () => clearInterval(timer);
  }, [active, ms]);
}

function remaining(expiresAt: number, now: number): string {
  const seconds = Math.max(0, Math.round((expiresAt - now) / 1000));
  const text = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  return t("Expires in {time}", { time: text });
}

async function copyText(text: string, fallback: HTMLTextAreaElement | null): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    if (fallback === null) return false;
    fallback.select();
    return document.execCommand("copy");
  }
}

type StepState = "pending" | "running" | "done" | "failed" | "skipped";

function Step({ state, children }: { state: StepState; children: React.ReactNode }) {
  return (
    <li className="flex items-start gap-2">
      <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center">
        {state === "running" ? (
          <Icon name="LoaderCircle" className="size-4 animate-spin text-muted-foreground" />
        ) : state === "done" || state === "skipped" ? (
          <Icon name="CircleCheck" className="size-4 text-emerald-600 dark:text-emerald-400" />
        ) : state === "failed" ? (
          <Icon name="CircleX" className="size-4 text-destructive" />
        ) : (
          <Icon name="Circle" className="size-4 text-muted-foreground/50" />
        )}
      </span>
      <span className={cn("min-w-0 flex-1", state === "pending" && "text-muted-foreground")}>{children}</span>
    </li>
  );
}

function backStep(job: JoinJob): StepState {
  if (job.back === "waiting") return "pending";
  if (job.back === "already") return "skipped";
  if (job.back === "off") return "pending";
  return job.back;
}

function meshStep(job: JoinJob): StepState {
  if (job.mesh === "waiting" || job.mesh === "off") return "pending";
  return job.mesh;
}

/** The installer's output, folded away until asked for. */
function LogDetails({ log }: { log: string[] }) {
  const [show, setShow] = useState(false);
  if (log.length === 0) return null;
  return (
    <div>
      <button
        type="button"
        className="text-xs text-muted-foreground underline-offset-2 hover:underline"
        onClick={() => setShow((value) => !value)}
      >
        {show ? t("Hide details") : t("Show details")}
      </button>
      {show ? (
        <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap rounded-md bg-muted/50 p-2 text-xs">
          {log.join("\n")}
        </pre>
      ) : null}
    </div>
  );
}

/** What a join is doing, step by step. */
function JoinSteps({ job, name }: { job: JoinJob; name: string }) {
  return (
    <div className="flex flex-col gap-2">
      <ol className="flex flex-col gap-1.5">
        <Step state={job.install === "running" ? "running" : job.install}>
          {job.install === "skipped"
            ? t("Already connected to {name}", { name })
            : t("Connecting to {name} (installs bb's machine service; a minute or two)", { name })}
        </Step>
        {job.back === "off" ? null : (
          <Step state={backStep(job)}>
            {job.back === "already"
              ? t("{name} was already connected to this computer", { name })
              : t("{name} connects to this computer", { name })}
          </Step>
        )}
        {job.mesh === "off" ? null : job.others.length === 0 ? (
          <Step state={meshStep(job)}>
            {job.mesh === "done"
              ? t("{name} is not connected to any other computer", { name })
              : t("Connecting to the other computers {name} is connected to", { name })}
          </Step>
        ) : (
          job.others.map((other, index) => (
            // The list only grows, in order.
            // biome-ignore lint/suspicious/noArrayIndexKey: see above
            <Step key={index} state={other.state === "waiting" ? "pending" : other.state}>
              {t("Connecting to {name} too, both ways", { name: other.label })}
              {other.error === null ? null : <span className="block text-xs text-destructive">{other.error}</span>}
            </Step>
          ))
        )}
      </ol>
      {job.error === null ? null : <Notice tone="error">{job.error}</Notice>}
      <LogDetails log={job.log} />
    </div>
  );
}

// ---- This computer invites another ------------------------------------------

function InviteFlow({ onClose }: { onClose: () => void }) {
  const rpc = useRpc<typeof rpcContract>();
  const [both, setBoth] = useState(true);
  const [mesh, setMesh] = useState(true);
  /** The computers this one is connected to, which the new one can connect to as well. */
  const [others, setOthers] = useState<string[]>([]);
  const [invite, setInvite] = useState<Invite | null>(null);
  const [status, setStatus] = useState<InviteStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const codeRef = useRef<HTMLTextAreaElement | null>(null);

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      setInvite(await rpc.call("invite_create", { connectBack: both, mesh: both && mesh && others.length > 0 }));
      setStatus(null);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };

  const cancel = async () => {
    if (invite !== null && status?.state !== "joined") {
      await rpc.call("invite_cancel", { hostId: invite.hostId }).catch(() => undefined);
    }
    onClose();
  };

  useEffect(() => {
    let live = true;
    rpc.call("servers_list", null).then(
      ({ servers }) => {
        if (live) setOthers(servers.map((server) => server.label));
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [rpc]);

  const backRunning = status?.back?.state === "running";
  const waiting = invite !== null && (status === null || status.state === "waiting" || backRunning);
  const now = useNow(invite !== null && (status === null || status.state === "waiting"));
  const poll = useCallback(() => {
    if (invite === null) return;
    rpc.call("invite_status", { hostId: invite.hostId }).then(setStatus, () => undefined);
  }, [invite, rpc]);
  useEvery(poll, STATUS_POLL_MS, waiting || (status?.state === "joined" && both && status.back === null));

  if (invite === null) {
    return (
      <div className="flex flex-col gap-3">
        <p className="text-muted-foreground">
          {t("Make a one-time code here, then paste it in Peers on the other computer.")}
        </p>
        <label className="flex items-start gap-2">
          <Checkbox checked={both} onCheckedChange={(value) => setBoth(value === true)} className="mt-0.5" />
          <span>
            {t("Connect both ways")}
            <span className="block text-xs text-muted-foreground">
              {t("Each computer sees the other's threads. Off: only the other computer sees this one's.")}
            </span>
          </span>
        </label>
        {both && others.length > 0 ? (
          <label className="flex items-start gap-2">
            <Checkbox checked={mesh} onCheckedChange={(value) => setMesh(value === true)} className="mt-0.5" />
            <span>
              {t("Also connect it to this computer's other computers")}
              <span className="block text-xs text-muted-foreground">
                {t("It connects with {names} too, both ways, so every computer sees every other's threads.", {
                  names: others.join(", "),
                })}
              </span>
            </span>
          </label>
        ) : null}
        {error === null ? null : <Notice tone="error">{error}</Notice>}
        <div className="flex gap-2">
          <Button onClick={() => void create()} disabled={busy}>
            {busy ? t("Creating…") : t("Create invite code")}
          </Button>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            {t("Cancel")}
          </Button>
        </div>
      </div>
    );
  }

  const joined = status?.state === "joined";
  const name = status?.machineName ?? t("The other computer");
  return (
    <div className="flex flex-col gap-3">
      {joined ? null : (
        <>
          <p>
            {t("On the other computer, open Peers → Join with a code, and paste this code.")}
          </p>
          <div className="flex items-stretch gap-2">
            <textarea
              ref={codeRef}
              readOnly
              value={invite.code}
              rows={2}
              onFocus={(event) => event.currentTarget.select()}
              className={cn(fieldClass, "min-w-0 flex-1 resize-none break-all font-mono text-xs")}
            />
            <Button
              variant="outline"
              className="h-auto shrink-0"
              onClick={() =>
                void copyText(invite.code, codeRef.current).then((ok) => {
                  setCopied(ok);
                  if (ok) setTimeout(() => setCopied(false), 2_000);
                })
              }
            >
              <Icon name={copied ? "Check" : "Copy"} className="size-4" />
              {copied ? t("Copied") : t("Copy")}
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            {status?.state === "expired" ? t("This code has expired.") : remaining(invite.expiresAt, now)}
            {" · "}
            {both
              ? t("Whoever uses this code can run agents on this computer, so use it only on your own computer.")
              : t("Whoever uses this code adds their computer to this bb, so use it only on your own computer.")}
          </p>
        </>
      )}
      <ol className="flex flex-col gap-1.5">
        <Step state={joined ? "done" : status?.state === "expired" || status?.state === "gone" ? "failed" : "running"}>
          {joined
            ? t("{name} joined this computer", { name })
            : status?.state === "gone"
              ? t("The invite was removed")
              : t("Waiting for the other computer…")}
        </Step>
        {both ? (
          <Step
            state={
              status?.back == null
                ? joined
                  ? "running"
                  : "pending"
                : status.back.state === "running"
                  ? "running"
                  : status.back.state === "failed"
                    ? "failed"
                    : "done"
            }
          >
            {t("This computer connects to {name}", { name })}
          </Step>
        ) : null}
      </ol>
      {status?.back?.error ? <Notice tone="error">{status.back.error}</Notice> : null}
      <div className="flex gap-2">
        {joined ? (
          <Button onClick={onClose}>{t("Done")}</Button>
        ) : status?.state === "expired" || status?.state === "gone" ? (
          <>
            <Button
              onClick={() => {
                setInvite(null);
                setStatus(null);
              }}
            >
              {t("Make a new code")}
            </Button>
            <Button variant="ghost" onClick={onClose}>
              {t("Close")}
            </Button>
          </>
        ) : (
          <Button variant="ghost" onClick={() => void cancel()}>
            {t("Cancel invite")}
          </Button>
        )}
      </div>
    </div>
  );
}

// ---- This computer joins another ------------------------------------------------

/** The host of an invite's address, which the code's maker does not choose the way it chooses the name. */
function addressHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function JoinFlow({ onClose }: { onClose: () => void }) {
  const rpc = useRpc<typeof rpcContract>();
  const [code, setCode] = useState("");
  const [check, setCheck] = useState<JoinCheck | null>(null);
  const [job, setJob] = useState<JoinJob | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const next = async () => {
    setBusy(true);
    setError(null);
    try {
      setCheck(await rpc.call("join_check", { code }));
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };

  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      setJob(await rpc.call("join_start", { code }));
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };

  const poll = useCallback(() => {
    if (job === null) return;
    rpc.call("join_status", { jobId: job.id }).then(
      ({ job: latest }) => {
        if (latest !== null) setJob(latest);
      },
      () => undefined,
    );
  }, [job?.id, rpc]);
  useEvery(poll, JOB_POLL_MS, job?.state === "running");

  if (job !== null) {
    return (
      <div className="flex flex-col gap-3">
        <JoinSteps job={job} name={job.serverLabel} />
        {job.state === "running" ? null : (
          <>
            {job.state === "done" && job.back !== "failed" ? (
              <p>
                {t("Connected. {name}'s threads show up in the Peers sidebar.", { name: job.serverLabel })}
              </p>
            ) : null}
            <div className="flex gap-2">
              <Button onClick={onClose}>{job.state === "done" ? t("Done") : t("Close")}</Button>
              {job.state === "failed" ? (
                <Button
                  variant="ghost"
                  onClick={() => {
                    setJob(null);
                    setCheck(null);
                  }}
                >
                  {t("Try again")}
                </Button>
              ) : null}
            </div>
          </>
        )}
      </div>
    );
  }

  if (check !== null) {
    const blocked = check.problem === "self" || check.problem === "expired" || (check.problem === "joined" && !check.connectBack);
    return (
      <div className="flex flex-col gap-3">
        <div className="rounded-lg border border-border px-3 py-2">
          <div className="flex items-center gap-2">
            <Icon name="Monitor" className="size-4 shrink-0 text-muted-foreground" />
            <span className="font-medium">{check.serverLabel}</span>
          </div>
          <div className="mt-0.5 truncate text-xs text-muted-foreground">{check.serverUrl}</div>
        </div>
        {check.problem === "self" ? (
          <Notice tone="error">
            {t("This code was made on this computer. Paste it on the other one.")}
          </Notice>
        ) : check.problem === "expired" ? (
          <Notice tone="error">{t("This code has expired. Make a new one.")}</Notice>
        ) : check.problem === "joined" ? (
          <Notice>
            {check.connectBack
              ? t("This computer is already connected to {name}. Continue to let it connect to this computer too.", { name: check.serverLabel })
              : t("This computer is already connected to {name}.", { name: check.serverLabel })}
          </Notice>
        ) : (
          <p className="text-muted-foreground">
            {t("This installs bb's machine service here, the same as Settings → Machines → Add a machine on {name}.", { name: check.serverLabel })}
            {check.connectBack
              ? ` ${t("Then {name} connects to this computer the same way.", { name: check.serverLabel })}`
              : ""}
            {check.mesh
              ? ` ${t("Then this computer connects with the other computers {name} is connected to, both ways.", { name: check.serverLabel })}`
              : ""}
          </p>
        )}
        {blocked ? null : (
          <Notice>
            {t("Connecting runs the installer {host} sends, on this computer. Use only codes you made yourself on your own computers.", {
              host: addressHost(check.serverUrl),
            })}
          </Notice>
        )}
        {error === null ? null : <Notice tone="error">{error}</Notice>}
        <div className="flex gap-2">
          {blocked ? null : (
            <Button onClick={() => void start()} disabled={busy}>
              {busy ? t("Starting…") : t("Connect")}
            </Button>
          )}
          <Button variant="ghost" onClick={() => setCheck(null)} disabled={busy}>
            {t("Back")}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <p className="text-muted-foreground">
        {t("Paste the invite code made in Peers on the other computer.")}
      </p>
      <textarea
        value={code}
        onChange={(event) => setCode(event.target.value)}
        rows={3}
        placeholder="bbpeers1.…"
        className={cn(fieldClass, "resize-none break-all font-mono text-xs")}
      />
      {error === null ? null : <Notice tone="error">{error}</Notice>}
      <div className="flex gap-2">
        <Button onClick={() => void next()} disabled={busy || code.trim() === ""}>
          {busy ? t("Checking…") : t("Next")}
        </Button>
        <Button variant="ghost" onClick={onClose} disabled={busy}>
          {t("Cancel")}
        </Button>
      </div>
    </div>
  );
}

// ---- This computer disconnects from another ---------------------------------------

/**
 * Disconnect this computer from a peer: say what that does, then follow bb's
 * installer removing the machine service. `onDone` gets the finished job; the
 * computer then drops out of the list this sits in.
 */
export function DisconnectFlow({
  server,
  onClose,
  onDone,
}: {
  server: PeerServer;
  onClose: () => void;
  onDone: (job: DisconnectJob) => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [job, setJob] = useState<DisconnectJob | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const name = server.label;

  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      setJob(await rpc.call("server_disconnect", { serverId: server.id }));
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };

  const poll = useCallback(() => {
    if (job === null) return;
    rpc.call("disconnect_status", { jobId: job.id }).then(
      ({ job: latest }) => {
        if (latest !== null) setJob(latest);
      },
      () => undefined,
    );
  }, [job?.id, rpc]);
  useEvery(poll, JOB_POLL_MS, job?.state === "running");

  const doneRef = useRef(onDone);
  doneRef.current = onDone;
  useEffect(() => {
    if (job?.state === "done") doneRef.current(job);
  }, [job]);

  if (job !== null) {
    return (
      <div className="flex flex-col gap-2">
        <ol className="flex flex-col gap-1.5">
          <Step state={job.state === "running" ? "running" : job.state}>
            {t("Stopping and removing the machine service for {name}", { name })}
          </Step>
        </ol>
        {job.error === null ? null : <Notice tone="error">{job.error}</Notice>}
        <LogDetails log={job.log} />
        {job.state === "failed" ? (
          <div className="flex gap-2">
            <Button size="sm" variant="outline" onClick={() => setJob(null)}>
              {t("Try again")}
            </Button>
            <Button size="sm" variant="ghost" onClick={onClose}>
              {t("Close")}
            </Button>
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <p className="font-medium">{t("Disconnect this computer from {name}?", { name })}</p>
      <p className="text-muted-foreground">
        {t("This stops and removes the machine service this computer runs for {name}, so {name}'s threads no longer open here. Work already running on {name} keeps running.", { name })}
      </p>
      <p className="text-xs text-muted-foreground">
        {t("If {name} also connected to this computer, that stays; disconnect it in Peers on {name}. This computer stays in {name}'s Settings → Machines, offline, until you remove it there.", { name })}
      </p>
      {error === null ? null : <Notice tone="error">{error}</Notice>}
      <div className="flex gap-2">
        <Button size="sm" variant="destructive" onClick={() => void start()} disabled={busy}>
          {busy ? t("Starting…") : t("Disconnect")}
        </Button>
        <Button size="sm" variant="ghost" onClick={onClose} disabled={busy}>
          {t("Cancel")}
        </Button>
      </div>
    </div>
  );
}

// ---- The card on the Peers page ---------------------------------------------------

export function ConnectCard({ highlight }: { highlight?: boolean }) {
  const [mode, setMode] = useState<"none" | "invite" | "join">("none");
  return (
    <section
      className={cn(
        "flex flex-col gap-3 rounded-lg border px-4 py-3",
        highlight === true && mode === "none" ? "border-foreground/30" : "border-border",
      )}
    >
      <h2 className="font-medium">{t("Connect a computer")}</h2>
      {mode === "none" ? (
        <>
          <p className="text-muted-foreground">
            {t("Invite on one computer, join with the code on the other. Both need bb with Peers.")}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => setMode("invite")}>
              <Icon name="UserPlus" className="size-4" />
              {t("Invite a computer")}
            </Button>
            <Button variant="outline" onClick={() => setMode("join")}>
              <Icon name="KeyRound" className="size-4" />
              {t("Join with a code")}
            </Button>
          </div>
        </>
      ) : mode === "invite" ? (
        <InviteFlow onClose={() => setMode("none")} />
      ) : (
        <JoinFlow onClose={() => setMode("none")} />
      )}
    </section>
  );
}
