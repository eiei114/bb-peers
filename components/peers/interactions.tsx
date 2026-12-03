// Approval and question cards for a remote thread's pending requests.
import { useState } from "react";
import type { Interaction, Resolution } from "@/contract";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { fieldClass } from "./shared";

const DECISION_LABELS: Record<"allow_once" | "allow_for_session" | "deny", string> = {
  allow_once: "Allow once",
  allow_for_session: "Allow for this session",
  deny: "Deny",
};

function ApprovalCard({
  interaction,
  busy,
  onResolve,
}: {
  interaction: Interaction;
  busy: boolean;
  onResolve: (resolution: Resolution) => void;
}) {
  const allow = interaction.decisions.filter((decision) => decision !== "deny");
  return (
    <>
      <div className="flex items-start gap-2">
        <Icon name="ShieldAlert" className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium">{interaction.title}</p>
          {interaction.reason === null ? null : (
            <p className="mt-0.5 text-xs text-muted-foreground">{interaction.reason}</p>
          )}
        </div>
      </div>
      {interaction.detail.trim() === "" ? null : (
        <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-background p-2 font-mono text-[11px]">
          {interaction.detail}
        </pre>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        {interaction.decisions.includes("deny") ? (
          <Button variant="outline" size="sm" disabled={busy} onClick={() => onResolve({ decision: "deny" })}>
            {DECISION_LABELS.deny}
          </Button>
        ) : null}
        {allow.map((decision, index) => (
          <Button
            key={decision}
            size="sm"
            variant={index === 0 ? "default" : "outline"}
            disabled={busy}
            onClick={() => onResolve({ decision, grantedPermissions: interaction.grantedPermissions ?? null })}
          >
            {DECISION_LABELS[decision]}
          </Button>
        ))}
      </div>
    </>
  );
}

type Answers = Record<string, { selected: string[]; freeText: string }>;

function QuestionCard({
  interaction,
  busy,
  onResolve,
}: {
  interaction: Interaction;
  busy: boolean;
  onResolve: (resolution: Resolution) => void;
}) {
  const [answers, setAnswers] = useState<Answers>({});
  const answerOf = (id: string) => answers[id] ?? { selected: [], freeText: "" };
  const toggle = (questionId: string, value: string, multi: boolean) => {
    setAnswers((current) => {
      const previous = current[questionId] ?? { selected: [], freeText: "" };
      const has = previous.selected.includes(value);
      const selected = multi
        ? has
          ? previous.selected.filter((item) => item !== value)
          : [...previous.selected, value].slice(0, 4)
        : has
          ? []
          : [value];
      return { ...current, [questionId]: { ...previous, selected } };
    });
  };
  const complete = interaction.questions.every((question) => {
    if (!question.required) return true;
    const answer = answerOf(question.id);
    return answer.selected.length > 0 || answer.freeText.trim() !== "";
  });
  const submit = () => {
    const out: Record<string, { selected: string[]; freeText?: string }> = {};
    for (const question of interaction.questions) {
      const answer = answerOf(question.id);
      const freeText = answer.freeText.trim();
      out[question.id] = { selected: answer.selected, ...(freeText === "" ? {} : { freeText }) };
    }
    onResolve({ kind: "user_answer", answers: out });
  };
  return (
    <>
      <div className="flex items-center gap-2">
        <Icon name="MessageCircleQuestion" className="size-4 shrink-0 text-sky-600 dark:text-sky-400" />
        <p className="text-sm font-medium">The agent is asking</p>
      </div>
      {interaction.questions.map((question) => {
        const answer = answerOf(question.id);
        const showFreeText = question.allowFreeText || question.options.length === 0;
        return (
          <fieldset key={question.id} className="flex flex-col gap-1.5">
            <legend className="mb-1 whitespace-pre-wrap text-sm">{question.prompt}</legend>
            {question.options.length === 0 ? null : (
              <div className="flex flex-col gap-1">
                {question.options.map((option) => {
                  const selected = answer.selected.includes(option.value);
                  return (
                    <button
                      key={option.value}
                      type="button"
                      disabled={busy}
                      aria-pressed={selected}
                      onClick={() => toggle(question.id, option.value, question.multiSelect)}
                      className={cn(
                        "flex items-start gap-2 rounded-md border px-2.5 py-1.5 text-left text-sm",
                        selected ? "border-primary bg-primary/10" : "border-border hover:bg-accent/50",
                      )}
                    >
                      <Icon
                        name={
                          question.multiSelect
                            ? selected
                              ? "SquareCheck"
                              : "Square"
                            : selected
                              ? "CircleCheck"
                              : "Circle"
                        }
                        className="mt-0.5 size-3.5 shrink-0"
                      />
                      <span className="min-w-0">
                        <span className="block">{option.label}</span>
                        {option.description === null ? null : (
                          <span className="block text-xs text-muted-foreground">{option.description}</span>
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
            {showFreeText ? (
              <input
                value={answer.freeText}
                disabled={busy}
                placeholder={question.options.length === 0 ? "Your answer" : "Or type an answer"}
                onChange={(event) => {
                  const freeText = event.target.value;
                  setAnswers((current) => ({
                    ...current,
                    [question.id]: { ...(current[question.id] ?? { selected: [] }), freeText },
                  }));
                }}
                className={fieldClass}
              />
            ) : null}
          </fieldset>
        );
      })}
      <div className="flex justify-end">
        <Button size="sm" disabled={busy || !complete} onClick={submit}>
          Answer
        </Button>
      </div>
    </>
  );
}

export function InteractionCards({
  interactions,
  webUrl,
  serverLabel,
  onResolve,
}: {
  interactions: Interaction[];
  webUrl: string;
  serverLabel: string;
  onResolve: (interaction: Interaction, resolution: Resolution) => Promise<void>;
}) {
  const [busyId, setBusyId] = useState<string | null>(null);
  if (interactions.length === 0) return null;
  const resolve = (interaction: Interaction) => (resolution: Resolution) => {
    setBusyId(interaction.id);
    void onResolve(interaction, resolution).finally(() => setBusyId(null));
  };
  return (
    <div className="flex flex-col gap-2">
      {interactions.map((interaction) => (
        <section
          key={interaction.id}
          className="flex flex-col gap-2 rounded-lg border border-amber-500/40 bg-amber-500/5 p-3"
        >
          {interaction.kind === "approval" ? (
            <ApprovalCard interaction={interaction} busy={busyId === interaction.id} onResolve={resolve(interaction)} />
          ) : interaction.kind === "user_question" ? (
            <QuestionCard interaction={interaction} busy={busyId === interaction.id} onResolve={resolve(interaction)} />
          ) : (
            <div className="flex items-center gap-2 text-sm">
              <Icon name="CircleAlert" className="size-4 shrink-0" />
              <span className="min-w-0 flex-1">{interaction.title} needs an answer in bb on {serverLabel}.</span>
              <Button variant="outline" size="sm" asChild>
                <a href={webUrl} target="_blank" rel="noreferrer">
                  Open
                </a>
              </Button>
            </div>
          )}
        </section>
      ))}
    </div>
  );
}
