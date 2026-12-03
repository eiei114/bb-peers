// Linked Servers — see and drive the threads of other bb servers this machine
// is enrolled in, from this bb's UI and CLI.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { rpcContract } from "./contract";
import type { LinkedServer, RemoteThread } from "./contract";
import {
  DirectoryCache,
  RemoteError,
  discoverLinks,
  machinesDir,
  remoteRequest,
  serverInfo,
  spawnedThreadId,
  textInput,
  toProjects,
  toRemoteThread,
  toTimelineRows,
  unwrapThread,
  type LinkCredential,
} from "./remote";

export { rpcContract };

const THREAD_PAGE = 80;

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    machinesDir: {
      type: "string",
      label: "Joined servers folder",
      description:
        "Where this machine's bb host daemon keeps the servers it joined. Leave empty for ~/.bb-machines.",
      default: "",
    },
  });
  const { machinesDir: dirSetting } = await settings.get();
  const dir = machinesDir(typeof dirSetting === "string" ? dirSetting : "");
  const directory = new DirectoryCache();

  async function links(): Promise<LinkCredential[]> {
    return discoverLinks(dir);
  }

  async function findLink(ref: string): Promise<LinkCredential> {
    const all = await links();
    if (all.length === 0) {
      throw new Error(
        `This machine has not joined any other bb server (nothing in ${dir}). On the other server run \`bb machine create --provider manual\` and run the printed command here.`,
      );
    }
    const wanted = ref.trim().toLowerCase();
    const byId = all.find((link) => link.id.toLowerCase() === wanted);
    if (byId !== undefined) return byId;
    // Matching by machine name needs each server's name; fetch the ones not
    // known yet (an unreachable server just keeps matching by id).
    await Promise.all(
      all
        .filter((link) => directory.peek(link.id) === undefined)
        .map((link) => directory.get(link).catch(() => undefined)),
    );
    const exact = all.find(
      (link) =>
        link.id.toLowerCase() === wanted ||
        (directory.peek(link.id)?.label ?? "").toLowerCase() === wanted,
    );
    if (exact !== undefined) return exact;
    const partial = all.filter(
      (link) =>
        link.id.toLowerCase().includes(wanted) ||
        (directory.peek(link.id)?.label ?? "").toLowerCase().includes(wanted),
    );
    if (partial.length === 1 && partial[0] !== undefined) return partial[0];
    const names = all.map((link) => link.id).join(", ");
    throw new Error(
      partial.length > 1
        ? `"${ref}" matches several linked servers: ${names}`
        : `No linked server matches "${ref}". Linked servers: ${names}`,
    );
  }

  async function listServers(): Promise<LinkedServer[]> {
    const all = await links();
    return Promise.all(
      all.map(async (link) => {
        try {
          return serverInfo(link, await directory.get(link), null);
        } catch (cause) {
          return serverInfo(link, directory.peek(link.id), errorText(cause));
        }
      }),
    );
  }

  async function listThreads(link: LinkCredential, archived = false): Promise<RemoteThread[]> {
    const dirInfo = await directory.get(link).catch(() => directory.peek(link.id));
    const query = new URLSearchParams({
      limit: String(THREAD_PAGE),
      archived: archived ? "true" : "false",
      hasParent: "false",
    });
    const body = await remoteRequest(link, "GET", `/api/v1/threads?${query}`);
    const list = Array.isArray(body)
      ? body
      : body !== null && typeof body === "object" && Array.isArray((body as { threads?: unknown }).threads)
        ? (body as { threads: unknown[] }).threads
        : [];
    return list
      .filter((item): item is Record<string, unknown> => item !== null && typeof item === "object")
      .filter((item) => item.visibility === undefined || item.visibility === "visible")
      .map((item) => toRemoteThread(item, dirInfo))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async function viewThread(link: LinkCredential, threadId: string) {
    const id = encodeURIComponent(threadId);
    const dirInfo = await directory.get(link).catch(() => directory.peek(link.id));
    const [threadBody, timeline] = await Promise.all([
      remoteRequest(link, "GET", `/api/v1/threads/${id}`),
      remoteRequest(link, "GET", `/api/v1/threads/${id}/timeline`),
    ]);
    return {
      server: serverInfo(link, dirInfo, null),
      thread: toRemoteThread(unwrapThread(threadBody), dirInfo),
      rows: toTimelineRows(timeline),
      webUrl: `${link.url}/threads/${id}`,
    };
  }

  async function send(link: LinkCredential, threadId: string, text: string) {
    // "auto" starts a turn when the thread is idle and queues behind a running
    // one, like sending from bb's own composer.
    await remoteRequest(link, "POST", `/api/v1/threads/${encodeURIComponent(threadId)}/send`, {
      input: textInput(text),
      mode: "auto",
    });
  }

  async function stop(link: LinkCredential, threadId: string) {
    await remoteRequest(link, "POST", `/api/v1/threads/${encodeURIComponent(threadId)}/stop`);
  }

  async function spawn(
    link: LinkCredential,
    args: { projectId: string; prompt: string; title?: string; providerId?: string; model?: string },
  ): Promise<string> {
    const body = await remoteRequest(link, "POST", "/api/v1/threads", {
      projectId: args.projectId,
      environment: { type: "project-default" },
      input: textInput(args.prompt),
      origin: "sdk",
      originKind: null,
      startedOnBehalfOf: null,
      ...(args.title === undefined || args.title === "" ? {} : { title: args.title }),
      ...(args.providerId === undefined ? {} : { providerId: args.providerId }),
      ...(args.model === undefined ? {} : { model: args.model }),
    });
    return spawnedThreadId(body);
  }

  async function output(link: LinkCredential, threadId: string): Promise<string> {
    const body = await remoteRequest(
      link,
      "GET",
      `/api/v1/threads/${encodeURIComponent(threadId)}/output`,
    );
    if (body !== null && typeof body === "object") {
      const value = (body as { output?: unknown }).output;
      if (typeof value === "string") return value;
    }
    return "";
  }

  async function waitIdle(
    link: LinkCredential,
    threadId: string,
    timeoutMs: number,
  ): Promise<RemoteThread> {
    const deadline = Date.now() + timeoutMs;
    const id = encodeURIComponent(threadId);
    for (;;) {
      const thread = toRemoteThread(
        unwrapThread(await remoteRequest(link, "GET", `/api/v1/threads/${id}`)),
        directory.peek(link.id),
      );
      if (thread.indicator !== "runtime" && thread.indicator !== "queued-waiting") return thread;
      if (Date.now() >= deadline) {
        throw new Error(`Thread ${threadId} is still ${thread.status} after ${Math.round(timeoutMs / 1000)}s`);
      }
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  }

  bb.rpc.register(rpcContract, {
    servers_list: async () => ({ servers: await listServers() }),
    threads_list: async ({ serverId, archived }) => ({
      threads: await listThreads(await findLink(serverId), archived ?? false),
    }),
    thread_view: async ({ serverId, threadId }) => viewThread(await findLink(serverId), threadId),
    thread_send: async ({ serverId, threadId, text }) => {
      await send(await findLink(serverId), threadId, text);
      return { ok: true };
    },
    thread_stop: async ({ serverId, threadId }) => {
      await stop(await findLink(serverId), threadId);
      return { ok: true };
    },
    projects_list: async ({ serverId }) => ({
      projects: toProjects(await directory.get(await findLink(serverId), true)),
    }),
    thread_spawn: async ({ serverId, projectId, prompt, title }) => ({
      threadId: await spawn(await findLink(serverId), { projectId, prompt, title }),
    }),
  });

  // ---- `bb linked` -------------------------------------------------------
  const usage = [
    "Usage:",
    "  bb linked servers [--json]",
    "  bb linked threads <server> [--archived] [--json]",
    "  bb linked projects <server> [--json]",
    "  bb linked show <server> <thread-id> [--json]",
    "  bb linked output <server> <thread-id>",
    "  bb linked tell <server> <thread-id> <message...>",
    "  bb linked spawn <server> --project <project-id> [--title <t>] [--provider <id>] [--model <id>] <prompt...>",
    "  bb linked wait <server> <thread-id> [--timeout <seconds>] [--json]",
    "  bb linked stop <server> <thread-id>",
    "",
    "<server> is a linked server's id, its machine name, or a unique part of either.",
  ].join("\n");

  function takeOption(args: string[], name: string): string | undefined {
    const index = args.indexOf(name);
    if (index === -1) return undefined;
    const value = args[index + 1];
    args.splice(index, value === undefined ? 1 : 2);
    return value;
  }

  function formatThread(thread: RemoteThread): string {
    const where = [thread.projectName, thread.machineName].filter(Boolean).join(" · ");
    return `${thread.id}  ${thread.status.padEnd(7)}  ${thread.title}${where === "" ? "" : `  (${where})`}`;
  }

  bb.cli.register({
    name: "linked",
    summary: "See and drive threads on other bb servers this machine has joined",
    commands: [
      { name: "servers", summary: "List linked servers", usage: "bb linked servers [--json]" },
      { name: "threads", summary: "List a linked server's threads", usage: "bb linked threads <server> [--archived] [--json]" },
      { name: "projects", summary: "List a linked server's projects", usage: "bb linked projects <server> [--json]" },
      { name: "show", summary: "Show a remote thread's conversation", usage: "bb linked show <server> <thread-id> [--json]" },
      { name: "output", summary: "Print a remote thread's final output", usage: "bb linked output <server> <thread-id>" },
      { name: "tell", summary: "Send a follow-up to a remote thread", usage: "bb linked tell <server> <thread-id> <message...>" },
      { name: "spawn", summary: "Start a thread on a linked server", usage: "bb linked spawn <server> --project <project-id> <prompt...>" },
      { name: "wait", summary: "Wait until a remote thread stops working", usage: "bb linked wait <server> <thread-id> [--timeout <seconds>]" },
      { name: "stop", summary: "Stop a remote thread", usage: "bb linked stop <server> <thread-id>" },
    ],
    async run(argv) {
      const args = [...argv];
      const json = args.includes("--json");
      const archived = args.includes("--archived");
      const rest = args.filter((arg) => arg !== "--json" && arg !== "--archived");
      const [command, ...params] = rest;
      const ok = (value: unknown, text: string) => ({
        exitCode: 0,
        stdout: json ? JSON.stringify(value, null, 2) : text,
      });
      const fail = (message: string) => ({ exitCode: 1, stderr: message });
      try {
        switch (command) {
          case undefined:
          case "help":
          case "--help":
          case "-h":
            return { exitCode: 0, stdout: usage };
          case "servers": {
            const servers = await listServers();
            if (servers.length === 0) return ok(servers, `No linked servers in ${dir}.`);
            return ok(
              servers,
              servers
                .map((server) => `${server.id}  ${server.label}  ${server.ok ? "ok" : `error: ${server.error}`}`)
                .join("\n"),
            );
          }
          case "threads": {
            const [ref] = params;
            if (ref === undefined) break;
            const threads = await listThreads(await findLink(ref), archived);
            return ok(threads, threads.length === 0 ? "No threads." : threads.map(formatThread).join("\n"));
          }
          case "projects": {
            const [ref] = params;
            if (ref === undefined) break;
            const projects = toProjects(await directory.get(await findLink(ref), true));
            return ok(
              projects,
              projects.map((project) => `${project.id}  ${project.name}  [${project.machines.join(", ")}]`).join("\n"),
            );
          }
          case "show": {
            const [ref, threadId] = params;
            if (ref === undefined || threadId === undefined) break;
            const view = await viewThread(await findLink(ref), threadId);
            const lines = [formatThread(view.thread), view.webUrl, ""];
            for (const row of view.rows) {
              if (row.kind === "user") lines.push(`> ${row.text.replace(/\n/gu, "\n> ")}`, "");
              else if (row.kind === "assistant") lines.push(row.text, "");
              else if (row.title !== null) lines.push(`[${row.kind}] ${row.title}${row.status === null ? "" : ` (${row.status})`}`);
            }
            return ok(view, lines.join("\n").trimEnd());
          }
          case "output": {
            const [ref, threadId] = params;
            if (ref === undefined || threadId === undefined) break;
            return { exitCode: 0, stdout: await output(await findLink(ref), threadId) };
          }
          case "tell": {
            const [ref, threadId, ...words] = params;
            const message = words.join(" ").trim();
            if (ref === undefined || threadId === undefined || message === "") break;
            await send(await findLink(ref), threadId, message);
            return ok({ ok: true }, `Sent to ${threadId}`);
          }
          case "spawn": {
            const options = [...params];
            const projectId = takeOption(options, "--project");
            const title = takeOption(options, "--title");
            const providerId = takeOption(options, "--provider");
            const model = takeOption(options, "--model");
            const [ref, ...words] = options;
            const prompt = words.join(" ").trim();
            if (ref === undefined || projectId === undefined || prompt === "") break;
            const link = await findLink(ref);
            const threadId = await spawn(link, { projectId, prompt, title, providerId, model });
            return ok({ threadId, webUrl: `${link.url}/threads/${threadId}` }, `Started ${threadId}\n${link.url}/threads/${threadId}`);
          }
          case "wait": {
            const options = [...params];
            const timeout = Number(takeOption(options, "--timeout") ?? "600");
            const [ref, threadId] = options;
            if (ref === undefined || threadId === undefined || !Number.isFinite(timeout)) break;
            const thread = await waitIdle(await findLink(ref), threadId, timeout * 1000);
            return ok(thread, formatThread(thread));
          }
          case "stop": {
            const [ref, threadId] = params;
            if (ref === undefined || threadId === undefined) break;
            await stop(await findLink(ref), threadId);
            return ok({ ok: true }, `Stopped ${threadId}`);
          }
        }
        return fail(usage);
      } catch (cause) {
        if (cause instanceof RemoteError || cause instanceof Error) return fail(cause.message);
        return fail(errorText(cause));
      }
    },
  });
}
