// What to do with each plugin on another computer, from what this computer
// and that one have. No imports at runtime, so the tests run it as it is.

export const ACTIONS = ["same", "install", "update", "enable", "disable", "replace", "remote-only", "skip"] as const;
/**
 * - same: nothing to do.
 * - install: that computer has no such plugin.
 * - update: it has an older one or other files.
 * - enable / disable: only whether it is on differs.
 * - replace: it has the plugin from another kind of source that bb cannot move
 *   in place; done only on request, since bb removes its settings there first.
 * - remote-only: only that computer has it; left alone.
 * - skip: left out (see the note).
 */
export type Action = (typeof ACTIONS)[number];

export const NOTES = ["excluded", "other-source", "managed-there", "folder-there", "self"] as const;
/**
 * - excluded: listed in the Don't sync setting.
 * - other-source: the same version, from another kind of source there.
 * - managed-there: that computer has it from Git or npm: bb there updates it
 *   to this version, or Replace installs this computer's copy instead.
 * - folder-there: that computer has it from a folder of its own.
 * - self: Peers Plugin Sync itself, which a computer only updates through bb there.
 */
export type Note = (typeof NOTES)[number];

export const MACHINE_STATES = ["ready", "missing", "outdated", "offline"] as const;
/** ready, missing (no Peers Plugin Sync there), outdated (one that cannot follow this one), offline. */
export type MachineState = (typeof MACHINE_STATES)[number];

export const ITEM_STATES = ["pending", "running", "done", "failed", "skipped"] as const;
export type ItemState = (typeof ITEM_STATES)[number];
export const JOB_STATES = ["running", "done", "failed"] as const;
export type JobState = (typeof JOB_STATES)[number];
export const PEER_JOB_STATES = ["queued", "running", "done", "failed", "unknown"] as const;
export type PeerJobState = (typeof PEER_JOB_STATES)[number];

export interface PluginState {
  id: string;
  name: string;
  version: string;
  enabled: boolean;
  status: string;
  kind: "path" | "managed";
  source: string;
  subdirectory: string | null;
  digest: string | null;
}

export interface PlanItem {
  pluginId: string;
  name: string;
  local: PluginState | null;
  remote: PluginState | null;
  action: Action;
  note: Note | null;
}

export interface PlanOptions {
  /** Plugin ids not to sync. */
  exclude: ReadonlySet<string>;
  /** Peers Plugin Sync's own id. */
  selfId: string;
}

function contentAction(mine: PluginState, theirs: PluginState, selfId: string): { action: Action; note: Note | null } {
  const self = mine.id === selfId;
  if (mine.kind === "path") {
    if (theirs.kind === "path") {
      if (theirs.digest !== null && theirs.digest === mine.digest) return { action: "same", note: null };
      return { action: "update", note: theirs.digest === null ? "folder-there" : null };
    }
    if (theirs.version === mine.version) return { action: "same", note: "other-source" };
    return { action: "update", note: self ? "self" : "managed-there" };
  }
  if (theirs.kind === "managed") {
    if (theirs.version === mine.version) return { action: "same", note: theirs.source === mine.source ? null : "other-source" };
    return { action: "update", note: theirs.source === mine.source ? null : "managed-there" };
  }
  if (theirs.version === mine.version) return { action: "same", note: "other-source" };
  return self ? { action: "skip", note: "self" } : { action: "replace", note: "folder-there" };
}

/** One item per plugin either computer has, this computer's first in its order. */
export function planFor(local: readonly PluginState[], remote: readonly PluginState[], options: PlanOptions): PlanItem[] {
  const theirsById = new Map(remote.map((plugin) => [plugin.id, plugin]));
  const items: PlanItem[] = [];
  for (const mine of local) {
    const theirs = theirsById.get(mine.id) ?? null;
    const base = { pluginId: mine.id, name: mine.name, local: mine, remote: theirs };
    if (options.exclude.has(mine.id)) {
      items.push({ ...base, action: "skip", note: "excluded" });
      continue;
    }
    if (theirs === null) {
      items.push({ ...base, action: "install", note: null });
      continue;
    }
    const content = contentAction(mine, theirs, options.selfId);
    if (content.action === "same" && theirs.enabled !== mine.enabled) {
      items.push({ ...base, action: mine.enabled ? "enable" : "disable", note: content.note });
    } else {
      items.push({ ...base, ...content });
    }
  }
  const mineIds = new Set(local.map((plugin) => plugin.id));
  for (const theirs of remote) {
    if (mineIds.has(theirs.id)) continue;
    items.push({ pluginId: theirs.id, name: theirs.name, local: null, remote: theirs, action: "remote-only", note: null });
  }
  return items;
}

/** Whether syncing has something to do for this item (a replace only when asked for). */
export function needsWork(item: PlanItem, replace: ReadonlySet<string>): boolean {
  switch (item.action) {
    case "install":
    case "update":
    case "enable":
    case "disable":
      return true;
    case "replace":
      return replace.has(item.pluginId);
    default:
      return false;
  }
}

/** The order to apply in: Peers Plugin Sync itself last, since installing it there restarts it. */
export function applyOrder<T extends { pluginId: string }>(items: readonly T[], selfId: string): T[] {
  return [...items.filter((item) => item.pluginId !== selfId), ...items.filter((item) => item.pluginId === selfId)];
}

/** A relative file path that stays inside the plugin's folder (forward slashes, no `..`). */
export function isSafeRelativePath(path: string): boolean {
  if (path.length === 0 || path.length > 500) return false;
  if (path.includes("\\") || path.includes("\0") || path.startsWith("/") || /^[A-Za-z]:/u.test(path)) return false;
  const parts = path.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) return false;
  return parts[0] !== "node_modules" && parts[0] !== ".git" && !parts.includes(".git");
}
