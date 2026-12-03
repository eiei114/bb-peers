// Connecting another computer in a few clicks: make an invite code here, or
// paste one made on the other computer.
import { useCallback, useEffect, useRef, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { Invite, InviteStatus, JoinCheck, JoinJob, rpcContract } from "@/contract";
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
  return t(`Expires in ${text}`, `有効期限 あと ${text}`);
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

/** What a join is doing, step by step. */
function JoinSteps({ job, name }: { job: JoinJob; name: string }) {
  const [showLog, setShowLog] = useState(false);
  return (
    <div className="flex flex-col gap-2">
      <ol className="flex flex-col gap-1.5">
        <Step state={job.install === "running" ? "running" : job.install}>
          {job.install === "skipped"
            ? t(`Already connected to ${name}`, `${name} には接続済み`)
            : t(`Connecting to ${name} (installs bb's machine service; a minute or two)`, `${name} に接続（bb のマシンサービスを入れます。1〜2分）`)}
        </Step>
        {job.back === "off" ? null : (
          <Step state={backStep(job)}>
            {job.back === "already"
              ? t(`${name} was already connected to this computer`, `${name} からこの PC へは接続済み`)
              : t(`${name} connects to this computer`, `${name} からこの PC へ接続`)}
          </Step>
        )}
      </ol>
      {job.error === null ? null : <Notice tone="error">{job.error}</Notice>}
      {job.log.length === 0 ? null : (
        <div>
          <button
            type="button"
            className="text-xs text-muted-foreground underline-offset-2 hover:underline"
            onClick={() => setShowLog((value) => !value)}
          >
            {showLog ? t("Hide details", "詳細を隠す") : t("Show details", "詳細を表示")}
          </button>
          {showLog ? (
            <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap rounded-md bg-muted/50 p-2 text-xs">
              {job.log.join("\n")}
            </pre>
          ) : null}
        </div>
      )}
    </div>
  );
}

// ---- This computer invites another ------------------------------------------

function InviteFlow({ onClose }: { onClose: () => void }) {
  const rpc = useRpc<typeof rpcContract>();
  const [both, setBoth] = useState(true);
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
      setInvite(await rpc.call("invite_create", { connectBack: both }));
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
          {t(
            "Make a one-time code here, then paste it in Peers on the other computer.",
            "ここで1回だけ使えるコードを作り、もう一方の PC の Peers に貼り付けます。",
          )}
        </p>
        <label className="flex items-start gap-2">
          <Checkbox checked={both} onCheckedChange={(value) => setBoth(value === true)} className="mt-0.5" />
          <span>
            {t("Connect both ways", "双方向に接続する")}
            <span className="block text-xs text-muted-foreground">
              {t(
                "Each computer sees the other's threads. Off: only the other computer sees this one's.",
                "お互いのスレッドが見えます。オフにすると、相手の PC からこの PC のスレッドが見えるだけになります。",
              )}
            </span>
          </span>
        </label>
        {error === null ? null : <Notice tone="error">{error}</Notice>}
        <div className="flex gap-2">
          <Button onClick={() => void create()} disabled={busy}>
            {busy ? t("Creating…", "作成中…") : t("Create invite code", "招待コードを作成")}
          </Button>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            {t("Cancel", "キャンセル")}
          </Button>
        </div>
      </div>
    );
  }

  const joined = status?.state === "joined";
  const name = status?.machineName ?? t("The other computer", "相手の PC");
  return (
    <div className="flex flex-col gap-3">
      {joined ? null : (
        <>
          <p>
            {t(
              "On the other computer, open Peers → Join with a code, and paste this code.",
              "もう一方の PC で Peers →「コードで参加」を開き、このコードを貼り付けてください。",
            )}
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
              {copied ? t("Copied", "コピー済み") : t("Copy", "コピー")}
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            {status?.state === "expired" ? t("This code has expired.", "このコードは期限切れです。") : remaining(invite.expiresAt, now)}
            {" · "}
            {both
              ? t(
                  "Whoever uses this code can run agents on this computer, so use it only on your own computer.",
                  "このコードを使った人は、この PC でエージェントを動かせるようになります。自分の PC でだけ使ってください。",
                )
              : t(
                  "Whoever uses this code adds their computer to this bb, so use it only on your own computer.",
                  "このコードを使うと、その PC がこの bb に追加されます。自分の PC でだけ使ってください。",
                )}
          </p>
        </>
      )}
      <ol className="flex flex-col gap-1.5">
        <Step state={joined ? "done" : status?.state === "expired" || status?.state === "gone" ? "failed" : "running"}>
          {joined
            ? t(`${name} joined this computer`, `${name} がこの PC に接続しました`)
            : status?.state === "gone"
              ? t("The invite was removed", "招待は削除されました")
              : t("Waiting for the other computer…", "相手の PC を待っています…")}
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
            {t(`This computer connects to ${name}`, `この PC から ${name} へ接続`)}
          </Step>
        ) : null}
      </ol>
      {status?.back?.error ? <Notice tone="error">{status.back.error}</Notice> : null}
      <div className="flex gap-2">
        {joined ? (
          <Button onClick={onClose}>{t("Done", "完了")}</Button>
        ) : status?.state === "expired" || status?.state === "gone" ? (
          <>
            <Button
              onClick={() => {
                setInvite(null);
                setStatus(null);
              }}
            >
              {t("Make a new code", "コードを作り直す")}
            </Button>
            <Button variant="ghost" onClick={onClose}>
              {t("Close", "閉じる")}
            </Button>
          </>
        ) : (
          <Button variant="ghost" onClick={() => void cancel()}>
            {t("Cancel invite", "招待を取り消す")}
          </Button>
        )}
      </div>
    </div>
  );
}

// ---- This computer joins another ------------------------------------------------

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
                {t(
                  `Connected. ${job.serverLabel}'s threads show up in the Peers sidebar.`,
                  `接続しました。${job.serverLabel} のスレッドが Peers のサイドバーに出ます。`,
                )}
              </p>
            ) : null}
            <div className="flex gap-2">
              <Button onClick={onClose}>{job.state === "done" ? t("Done", "完了") : t("Close", "閉じる")}</Button>
              {job.state === "failed" ? (
                <Button
                  variant="ghost"
                  onClick={() => {
                    setJob(null);
                    setCheck(null);
                  }}
                >
                  {t("Try again", "やり直す")}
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
            {t("This code was made on this computer. Paste it on the other one.", "このコードはこの PC で作られたものです。もう一方の PC に貼り付けてください。")}
          </Notice>
        ) : check.problem === "expired" ? (
          <Notice tone="error">{t("This code has expired. Make a new one.", "このコードは期限切れです。作り直してください。")}</Notice>
        ) : check.problem === "joined" ? (
          <Notice>
            {check.connectBack
              ? t(
                  `This computer is already connected to ${check.serverLabel}. Continue to let it connect to this computer too.`,
                  `この PC は ${check.serverLabel} に接続済みです。続けると、${check.serverLabel} からこの PC への接続だけ行います。`,
                )
              : t(`This computer is already connected to ${check.serverLabel}.`, `この PC は ${check.serverLabel} に接続済みです。`)}
          </Notice>
        ) : (
          <p className="text-muted-foreground">
            {t(
              `This installs bb's machine service here, the same as Settings → Machines → Add a machine on ${check.serverLabel}.`,
              `この PC に bb のマシンサービスを入れます（${check.serverLabel} の 設定 → Machines → Add a machine と同じ処理です）。`,
            )}
            {check.connectBack
              ? ` ${t(`Then ${check.serverLabel} connects to this computer the same way.`, `そのあと ${check.serverLabel} からもこの PC へ同じように接続します。`)}`
              : ""}
          </p>
        )}
        {error === null ? null : <Notice tone="error">{error}</Notice>}
        <div className="flex gap-2">
          {blocked ? null : (
            <Button onClick={() => void start()} disabled={busy}>
              {busy ? t("Starting…", "開始中…") : t("Connect", "接続する")}
            </Button>
          )}
          <Button variant="ghost" onClick={() => setCheck(null)} disabled={busy}>
            {t("Back", "戻る")}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <p className="text-muted-foreground">
        {t(
          "Paste the invite code made in Peers on the other computer.",
          "もう一方の PC の Peers で作った招待コードを貼り付けてください。",
        )}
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
          {busy ? t("Checking…", "確認中…") : t("Next", "次へ")}
        </Button>
        <Button variant="ghost" onClick={onClose} disabled={busy}>
          {t("Cancel", "キャンセル")}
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
      <h2 className="font-medium">{t("Connect a computer", "PC を接続")}</h2>
      {mode === "none" ? (
        <>
          <p className="text-muted-foreground">
            {t(
              "Invite on one computer, join with the code on the other. Both need bb with Peers.",
              "片方の PC で招待し、もう片方でそのコードを使って参加します。両方に bb と Peers が必要です。",
            )}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => setMode("invite")}>
              <Icon name="UserPlus" className="size-4" />
              {t("Invite a computer", "PC を招待")}
            </Button>
            <Button variant="outline" onClick={() => setMode("join")}>
              <Icon name="KeyRound" className="size-4" />
              {t("Join with a code", "コードで参加")}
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
