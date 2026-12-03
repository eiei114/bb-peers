// Start a thread on a peer server: project, machine and workspace, agent,
// model, reasoning, permissions, a prompt, and files.
import { useCallback, useEffect, useMemo, useState } from "react";
import type { ClipboardEvent, FormEvent, KeyboardEvent, ReactNode } from "react";
import { useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import type { ExecutionOptions, RemoteProject, rpcContract } from "@/contract";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  AttachButton,
  AttachmentChips,
  Notice,
  PANEL_PATH,
  errorText,
  fieldClass,
  routePath,
  useAttachments,
} from "./shared";

type Workspace = "project-default" | "checkout" | "worktree";

function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: ReactNode }) {
  return (
    <label className="flex min-w-0 flex-col gap-1 text-sm">
      <span className="text-xs text-muted-foreground">{label}</span>
      {children}
      {hint === undefined || hint === null ? null : <span className="text-xs text-muted-foreground">{hint}</span>}
    </label>
  );
}

export function NewThreadPage({ serverId }: { serverId: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const nav = useBbNavigate();
  const [projects, setProjects] = useState<RemoteProject[] | null>(null);
  const [projectId, setProjectId] = useState("");
  const [hostId, setHostId] = useState("");
  const [workspace, setWorkspace] = useState<Workspace>("checkout");
  const [providerId, setProviderId] = useState("");
  const [model, setModel] = useState("");
  const [reasoningLevel, setReasoningLevel] = useState("");
  const [permissionMode, setPermissionMode] = useState("");
  const [options, setOptions] = useState<ExecutionOptions | null>(null);
  const [optionsError, setOptionsError] = useState<string | null>(null);
  const [prompt, setPrompt] = useState("");
  const [title, setTitle] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const reportError = useCallback((message: string) => setError(message), []);
  const attachments = useAttachments(reportError);

  useEffect(() => {
    let cancelled = false;
    setProjects(null);
    setError(null);
    rpc.call("projects_list", { serverId }).then(
      (result) => {
        if (cancelled) return;
        setProjects(result.projects);
        setProjectId((current) =>
          result.projects.some((project) => project.id === current) ? current : (result.projects[0]?.id ?? ""),
        );
      },
      (cause) => {
        if (!cancelled) setError(errorText(cause));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [rpc, serverId]);

  const project = useMemo(() => projects?.find((item) => item.id === projectId), [projects, projectId]);

  // A machine choice only makes sense within the chosen project.
  useEffect(() => {
    setHostId((current) => (project?.sources.some((source) => source.hostId === current) ? current : ""));
  }, [project]);

  useEffect(() => {
    if (projectId === "") return;
    let cancelled = false;
    setOptionsError(null);
    rpc
      .call("execution_options", {
        serverId,
        projectId,
        ...(hostId === "" ? {} : { hostId }),
        ...(providerId === "" ? {} : { providerId }),
      })
      .then(
        (result) => {
          if (cancelled) return;
          setOptions(result);
          setModel((current) => (result.models.some((item) => item.id === current) ? current : ""));
          setOptionsError(result.modelLoadError);
        },
        (cause) => {
          if (!cancelled) {
            setOptions(null);
            setOptionsError(errorText(cause));
          }
        },
      );
    return () => {
      cancelled = true;
    };
  }, [rpc, serverId, projectId, hostId, providerId]);

  const provider = options?.providers.find((item) => item.id === providerId);
  const selectedModel = options?.models.find((item) => item.id === model);
  const reasoningChoices = useMemo(() => {
    if (selectedModel !== undefined && selectedModel.reasoningEfforts.length > 0) {
      return selectedModel.reasoningEfforts.map((id) => ({ id, label: id }));
    }
    return provider?.reasoningLevels ?? [];
  }, [provider, selectedModel]);
  const permissionChoices = useMemo(() => provider?.permissionModes ?? [], [provider]);

  useEffect(() => {
    setReasoningLevel((current) => (reasoningChoices.some((item) => item.id === current) ? current : ""));
  }, [reasoningChoices]);
  useEffect(() => {
    setPermissionMode((current) => (permissionChoices.includes(current) ? current : ""));
  }, [permissionChoices]);

  const canStart = !pending && projectId !== "" && (prompt.trim() !== "" || attachments.files.length > 0);

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!canStart) return;
    setPending(true);
    setError(null);
    try {
      const { threadId } = await rpc.call("thread_spawn", {
        serverId,
        projectId,
        prompt,
        ...(title.trim() === "" ? {} : { title: title.trim() }),
        ...(hostId === "" ? {} : { hostId, workspace }),
        ...(attachments.uploads.length === 0 ? {} : { attachments: attachments.uploads }),
        ...(providerId === "" ? {} : { providerId }),
        ...(model === "" ? {} : { model }),
        ...(reasoningLevel === "" ? {} : { reasoningLevel }),
        ...(permissionMode === "" ? {} : { permissionMode }),
      });
      attachments.clear();
      nav.toPluginPanel(PANEL_PATH, { subPath: routePath({ kind: "thread", serverId, threadId }) });
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setPending(false);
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

  const defaultSource = project?.sources.find((source) => source.isDefault) ?? project?.sources[0];
  const chosenSource = project?.sources.find((source) => source.hostId === hostId);

  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto">
      <form
        onSubmit={(event) => void submit(event)}
        className="mx-auto box-border flex w-full max-w-2xl flex-col gap-4 px-4 py-6"
      >
        <h1 className="text-base font-medium">New thread on a peer server</h1>
        {error === null ? null : <Notice tone="error">{error}</Notice>}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="Project">
            <select
              value={projectId}
              onChange={(event) => setProjectId(event.target.value)}
              disabled={projects === null}
              className={fieldClass}
            >
              {projects === null ? <option>Loading…</option> : null}
              {projects?.length === 0 ? <option value="">No projects</option> : null}
              {projects?.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          </Field>
          <Field
            label="Machine"
            hint={
              hostId === ""
                ? defaultSource === undefined
                  ? null
                  : `Project default: ${defaultSource.machineName}`
                : (chosenSource?.path ?? null)
            }
          >
            <select
              value={hostId}
              onChange={(event) => setHostId(event.target.value)}
              disabled={project === undefined}
              className={fieldClass}
            >
              <option value="">Project default</option>
              {project?.sources.map((source) => (
                <option key={source.hostId} value={source.hostId}>
                  {source.machineName}
                  {source.isDefault ? " (default)" : ""}
                </option>
              ))}
            </select>
          </Field>
          {hostId === "" ? null : (
            <Field label="Workspace">
              <select
                value={workspace}
                onChange={(event) => setWorkspace(event.target.value as Workspace)}
                className={fieldClass}
              >
                <option value="checkout">Work in the checkout</option>
                <option value="worktree">New worktree from the default branch</option>
              </select>
            </Field>
          )}
          <Field label="Agent">
            <select
              value={providerId}
              onChange={(event) => setProviderId(event.target.value)}
              disabled={options === null}
              className={fieldClass}
            >
              <option value="">Default</option>
              {options?.providers.map((item) => (
                <option key={item.id} value={item.id} disabled={!item.available}>
                  {item.displayName}
                  {item.available ? "" : " (unavailable)"}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Model">
            <select
              value={model}
              onChange={(event) => setModel(event.target.value)}
              disabled={options === null || options.models.length === 0}
              className={fieldClass}
            >
              <option value="">Default</option>
              {options?.models.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.displayName}
                  {item.isDefault ? " (default)" : ""}
                </option>
              ))}
            </select>
          </Field>
          {reasoningChoices.length === 0 ? null : (
            <Field label="Reasoning">
              <select
                value={reasoningLevel}
                onChange={(event) => setReasoningLevel(event.target.value)}
                className={fieldClass}
              >
                <option value="">Default</option>
                {reasoningChoices.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.label}
                  </option>
                ))}
              </select>
            </Field>
          )}
          {permissionChoices.length === 0 ? null : (
            <Field label="Permissions">
              <select
                value={permissionMode}
                onChange={(event) => setPermissionMode(event.target.value)}
                className={fieldClass}
              >
                <option value="">Default</option>
                {permissionChoices.map((mode) => (
                  <option key={mode} value={mode}>
                    {mode}
                  </option>
                ))}
              </select>
            </Field>
          )}
        </div>
        {optionsError === null ? null : (
          <p className="text-xs text-muted-foreground">Could not load every model: {optionsError}</p>
        )}

        <Field label="Title (optional)">
          <input value={title} onChange={(event) => setTitle(event.target.value)} className={fieldClass} />
        </Field>

        <div className="flex flex-col gap-2">
          <AttachmentChips files={attachments.files} onRemove={attachments.remove} />
          <div className="flex flex-col rounded-lg border border-input bg-background focus-within:ring-2 focus-within:ring-ring">
            <textarea
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              onKeyDown={onKeyDown}
              onPaste={onPaste}
              rows={8}
              aria-label="Prompt"
              placeholder="What should the agent do?  (Ctrl/⌘+Enter to start)"
              className="resize-y bg-transparent px-3 py-2 text-sm outline-none"
            />
            <div className="flex items-center gap-1 px-1.5 pb-1.5">
              <AttachButton onFiles={attachments.add} disabled={pending} />
              <span className="flex-1" />
              <Button type="submit" size="sm" disabled={!canStart}>
                <Icon name="ArrowUp" className="size-4" />
                {pending ? "Starting…" : "Start thread"}
              </Button>
            </div>
          </div>
        </div>
      </form>
    </div>
  );
}
