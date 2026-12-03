// Names shared by the Peers provider declaration (server.ts) and its bridge.

export const PEERS_PROVIDER_ID = "peers";

/** bb's implicit personal project: threads with a machine but no repository. Same id on every server. */
export const PERSONAL_PROJECT_ID = "proj_personal";

/** The model the picker offers before the bridge has listed the peers' models. */
export const AUTO_MODEL_ID = "peers-auto";

/**
 * A Peers "model" names where the thread runs: the peer server, its agent, and
 * that agent's model. bb stores it on the thread like any model id.
 */
export interface PeerTarget {
  serverId: string;
  providerId: string;
  model: string;
}

const SEPARATOR = "|";

export function encodeTarget(target: PeerTarget): string {
  return [target.serverId, target.providerId, target.model].join(SEPARATOR);
}

export function decodeTarget(model: string | undefined | null): PeerTarget | null {
  if (model === undefined || model === null) return null;
  const parts = model.split(SEPARATOR);
  if (parts.length < 3) return null;
  const [serverId, providerId, ...rest] = parts;
  const name = rest.join(SEPARATOR);
  if (!serverId || !providerId || !name) return null;
  return { serverId, providerId, model: name };
}

/**
 * The bridge's provider thread id: the peer server, its thread id ("" until
 * created), and the local thread. bb lets one provider session belong to one
 * thread only, and several local threads may follow the same peer thread
 * (a mirror reopened after archiving), so the local thread id keeps it unique.
 */
export function encodeProviderThreadId(serverId: string, remoteThreadId: string | null, localThreadId: string): string {
  return [serverId, remoteThreadId ?? "", localThreadId].join(SEPARATOR);
}

export function decodeProviderThreadId(value: string): { serverId: string; remoteThreadId: string | null } | null {
  const [serverId, remoteThreadId] = value.split(SEPARATOR);
  if (!serverId) return null;
  return { serverId, remoteThreadId: remoteThreadId ? remoteThreadId : null };
}

/**
 * The first message of a local thread that mirrors an existing peer thread.
 * The bridge binds to that thread instead of starting a new one.
 */
export function attachMessage(serverId: string, remoteThreadId: string): string {
  return `[peers:attach ${serverId} ${remoteThreadId}]`;
}

export function parseAttachMessage(text: string): { serverId: string; remoteThreadId: string } | null {
  const match = /\[peers:attach (\S+) (\S+)\]/u.exec(text);
  if (match === null) return null;
  return { serverId: match[1] as string, remoteThreadId: match[2] as string };
}

/** A git remote URL reduced to host/owner/repo, so SSH and HTTPS forms compare equal. */
export function normalizeGitRemote(url: string): string {
  return url
    .trim()
    .toLowerCase()
    .replace(/^git@([^:]+):/u, "$1/")
    .replace(/^[a-z+]+:\/\/(?:[^@/]+@)?/u, "")
    .replace(/\.git$/u, "")
    .replace(/\/+$/u, "");
}

/**
 * The project in `projects` that matches one on the other server: the same git
 * remote (preferring the same name among those), else the same name.
 */
export function matchProject<T extends { name?: unknown; gitRemoteUrl?: unknown }>(
  projects: readonly T[],
  wanted: { name: string; gitRemoteUrl?: string | null },
): T | undefined {
  const name = wanted.name.toLowerCase();
  const sameName = (project: T) => typeof project.name === "string" && project.name.toLowerCase() === name;
  const remote = wanted.gitRemoteUrl ? normalizeGitRemote(wanted.gitRemoteUrl) : null;
  const sameRemote =
    remote === null
      ? []
      : projects.filter(
          (project) => typeof project.gitRemoteUrl === "string" && normalizeGitRemote(project.gitRemoteUrl) === remote,
        );
  return sameRemote.find(sameName) ?? sameRemote[0] ?? projects.find(sameName);
}
