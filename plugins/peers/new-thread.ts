// New thread, as in T3 Code: every project on every machine, for the
// sidebar's New thread picker. A machine is one of this bb's own (this
// computer, or a computer joined to it), so a thread there runs on it with
// its own agents and models, and the composer's model picker shows those. A
// connected computer's own bb (Peers) also says which projects that computer
// has, so they show before they are set up here; choosing one adds its folder
// here once, to the project here with the same git remote (or name), or as a
// new project.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { NewThreadHost, NewThreadRow, NewThreadTargets } from "./contract";
import { asArray, hostOf, type DirectoryCache, type PeerCredential } from "./remote";
import { PEERS_PROVIDER_ID, PERSONAL_PROJECT_ID, matchProject } from "./bridge/target";

/** How long the picker waits for one computer's own bb before leaving its projects out. */
const PEER_TIMEOUT_MS = 6_000;

export interface NewThreadDeps {
  peers: () => Promise<PeerCredential[]>;
  directory: DirectoryCache;
}

interface Source {
  hostId: string;
  path: string;
  isDefault: boolean;
}

interface Project {
  id: string;
  name: string;
  gitRemoteUrl: string | null;
  sources: Source[];
}

type Json = Record<string, unknown>;

function str(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** A folder on a machine, compared without trailing slashes (and without case on Windows). */
function pathKey(hostId: string, path: string): string {
  const plain = path.replace(/[\\/]+$/u, "").replace(/\\/gu, "/");
  return `${hostId}\n${/^[a-z]:\//iu.test(plain) ? plain.toLowerCase() : plain}`;
}

/** The same machine name, compared without case or Unicode form differences. */
export function sameName(a: string, b: string): boolean {
  return a.normalize("NFC").trim().toLowerCase() === b.normalize("NFC").trim().toLowerCase();
}

export function createNewThread(bb: BbPluginApi, deps: NewThreadDeps) {
  async function hosts(): Promise<NewThreadHost[]> {
    return asArray(await bb.sdk.hosts.list(), "hosts")
      .filter((host): host is Json & { id: string } => typeof host.id === "string")
      .map((host) => ({
        id: host.id,
        name: str(host.name) ?? host.id,
        local: host.route === null || host.route === undefined,
        connected: host.status === "connected",
      }));
  }

  async function projects(): Promise<Project[]> {
    const list = (await bb.sdk.projects.list()) as unknown as Json[];
    return list
      .filter((project) => typeof project.id === "string" && project.id !== PERSONAL_PROJECT_ID)
      .map((project) => ({
        id: project.id as string,
        name: str(project.name) ?? (project.id as string),
        gitRemoteUrl: str(project.gitRemoteUrl),
        sources: asArray(project.sources)
          .map((source) => ({
            hostId: str(source.hostId) ?? "",
            path: str(source.path) ?? "",
            isDefault: source.isDefault === true,
          }))
          .filter((source) => source.hostId !== "" && source.path !== ""),
      }));
  }

  async function targets(): Promise<NewThreadTargets> {
    const [machines, local, peers] = await Promise.all([hosts(), projects(), deps.peers()]);
    const known = new Set(machines.map((host) => host.id));
    const rows: NewThreadRow[] = [];
    const taken = new Set<string>();

    // Each project here, on each machine it has a folder on.
    for (const project of local) {
      const byHost = new Map<string, Source>();
      for (const source of project.sources) {
        if (!byHost.has(source.hostId) || source.isDefault) byHost.set(source.hostId, source);
      }
      for (const [hostId, source] of byHost) {
        if (!known.has(hostId)) continue;
        rows.push({ key: `${project.id}:${hostId}`, name: project.name, hostId, path: source.path, projectId: project.id, ready: true });
        taken.add(`${project.id}:${hostId}`);
        taken.add(pathKey(hostId, source.path));
      }
    }

    // What each connected computer's own bb has that is not set up here yet.
    const unreachable: NewThreadTargets["unreachable"] = [];
    await Promise.all(
      peers.map(async (peer) => {
        const label = () => deps.directory.peek(peer.id)?.label ?? hostOf(peer.url);
        try {
          const dir = await withTimeout(deps.directory.get(peer), PEER_TIMEOUT_MS, `${label()} did not answer`);
          // The same computer, joined to this bb as a machine.
          const host = dir.label === null ? undefined : machines.find((candidate) => !candidate.local && sameName(candidate.name, dir.label as string));
          if (host === undefined || dir.mainHostId === null) return;
          for (const project of dir.projects.values()) {
            if (project.id === PERSONAL_PROJECT_ID) continue;
            // Only its folders on that computer itself, not on machines joined to it.
            const own = project.sources.filter((source) => source.hostId === dir.mainHostId && source.path !== null);
            const path = (own.find((source) => source.isDefault) ?? own[0])?.path ?? null;
            if (path === null || taken.has(pathKey(host.id, path))) continue;
            const match = matchProject(local, { name: project.name, gitRemoteUrl: project.gitRemoteUrl });
            if (match !== undefined && taken.has(`${match.id}:${host.id}`)) continue;
            rows.push({
              key: `${host.id}:${project.id}`,
              name: match?.name ?? project.name,
              hostId: host.id,
              path,
              projectId: match?.id ?? null,
              ready: false,
            });
            if (match !== undefined) taken.add(`${match.id}:${host.id}`);
            taken.add(pathKey(host.id, path));
          }
        } catch (cause) {
          unreachable.push({ label: label(), error: errorText(cause) });
        }
      }),
    );
    return { hosts: machines, rows, unreachable };
  }

  /** Add a project's folder on a machine here: to the project here, or as a new project. */
  async function prepare(input: { projectId: string | null; name: string; hostId: string; path: string }): Promise<string> {
    if (input.projectId !== null) {
      const project = (await projects()).find((candidate) => candidate.id === input.projectId);
      if (project === undefined) throw new Error(`No project ${input.projectId} here`);
      // Already added (another window, or a moment ago).
      if (project.sources.some((source) => source.hostId === input.hostId)) return project.id;
      await bb.sdk.projects.sources.add({
        projectId: project.id,
        type: "local_path",
        hostId: input.hostId,
        path: input.path,
      });
      return project.id;
    }
    const created = (await bb.sdk.projects.create({
      name: input.name,
      source: { type: "local_path", hostId: input.hostId, path: input.path },
    })) as unknown as Json;
    const id = str(created.id) ?? str((created.project as Json | undefined)?.id);
    if (id === null) throw new Error(`bb did not say which project it added for ${input.name}`);
    return id;
  }

  /** An agent a machine can run for a project: the project's default when that machine has it, else its first. */
  async function execution(projectId: string, hostId: string): Promise<{ providerId: string | null; model: string | null }> {
    const providers = (await bb.sdk.providers.list({ hostId })) as unknown as Json[];
    const usable = providers.filter(
      (provider) => provider.available === true && typeof provider.id === "string" && provider.id !== PEERS_PROVIDER_ID,
    );
    try {
      const defaults = (await bb.sdk.projects.defaultExecutionOptions({ projectId } as never)) as Json | null;
      const providerId = str(defaults?.providerId);
      if (providerId !== null && usable.some((provider) => provider.id === providerId)) {
        return { providerId, model: str(defaults?.model) };
      }
    } catch {
      // no defaults for the project; the machine's first agent
    }
    return { providerId: (usable[0]?.id as string | undefined) ?? null, model: null };
  }

  return {
    handlers: {
      new_thread_targets: async () => targets(),
      new_thread_prepare: async (input: { projectId: string | null; name: string; hostId: string; path: string }) => ({
        projectId: await prepare(input),
      }),
      new_thread_execution: async ({ projectId, hostId }: { projectId: string; hostId: string }) =>
        execution(projectId, hostId),
    },
  };
}
