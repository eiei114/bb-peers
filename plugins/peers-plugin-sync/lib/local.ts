// The plugins a computer has, as Peers Plugin Sync compares them: not the ones
// included with bb, each a folder (sent as its files) or a source bb fetches.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { folderManifest, type FolderManifest } from "./files";
import type { PluginState } from "./plan";

/** One row of bb's plugin list, the fields used here. */
export interface InstalledRow {
  id: string;
  name: string;
  version: string;
  enabled: boolean;
  status: string;
  source: string;
  rootDir: string | null;
  provenance: string;
}

export interface LocalPlugin extends PluginState {
  /** The folder, for one installed from a folder. */
  dir: string | null;
}

function str(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

export async function installedRows(bb: BbPluginApi): Promise<InstalledRow[]> {
  const result = (await bb.sdk.plugins.list()) as { plugins?: unknown };
  const rows = Array.isArray(result.plugins) ? (result.plugins as Record<string, unknown>[]) : [];
  return rows
    .filter((row) => typeof row.id === "string")
    .map((row) => ({
      id: row.id as string,
      name: str(row.name, row.id as string),
      version: str(row.version, "0.0.0"),
      enabled: row.enabled === true,
      status: str(row.status, "unknown"),
      source: str(row.source),
      rootDir: typeof row.rootDir === "string" ? row.rootDir : null,
      provenance: str(row.provenance),
    }));
}

/** Plugins included with bb are on every computer already. */
export function isSyncable(row: InstalledRow): boolean {
  return row.provenance !== "builtin" && row.source.length > 0;
}

export function folderOf(row: InstalledRow): string | null {
  if (!row.source.startsWith("path:")) return null;
  return row.rootDir ?? row.source.slice("path:".length);
}

export function createLocal(bb: BbPluginApi) {
  /** Subdirectories of Git sources, by plugin and source (they do not change without a reinstall). */
  const subdirectories = new Map<string, string | null>();

  async function subdirectoryOf(row: InstalledRow): Promise<string | null> {
    if (!row.source.startsWith("git:")) return null;
    const key = `${row.id}\n${row.source}`;
    if (subdirectories.has(key)) return subdirectories.get(key) ?? null;
    let value: string | null = null;
    try {
      const detail = (await bb.sdk.plugins.getSource({ pluginId: row.id })) as { subdirectory?: unknown };
      value = typeof detail.subdirectory === "string" && detail.subdirectory.length > 0 ? detail.subdirectory : null;
    } catch {
      value = null;
    }
    subdirectories.set(key, value);
    return value;
  }

  /** This computer's plugins to sync, each folder with its files' digest. */
  async function plugins(): Promise<{ plugins: LocalPlugin[]; manifests: Map<string, FolderManifest> }> {
    const rows = (await installedRows(bb)).filter(isSyncable);
    const manifests = new Map<string, FolderManifest>();
    const out: LocalPlugin[] = [];
    for (const row of rows) {
      const dir = folderOf(row);
      let digest: string | null = null;
      if (dir !== null) {
        try {
          const manifest = await folderManifest(dir);
          manifests.set(row.id, manifest);
          digest = manifest.digest;
        } catch (cause) {
          bb.log.warn(`Peers Plugin Sync could not read ${row.id}'s folder ${dir}: ${cause instanceof Error ? cause.message : String(cause)}`);
          continue;
        }
      }
      out.push({
        id: row.id,
        name: row.name,
        version: row.version,
        enabled: row.enabled,
        status: row.status,
        kind: dir !== null ? "path" : "managed",
        source: row.source,
        subdirectory: await subdirectoryOf(row),
        digest,
        dir,
      });
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    return { plugins: out, manifests };
  }

  return { plugins };
}

/** Without the folder, for the wire. */
export function toState(plugin: LocalPlugin): PluginState {
  const { dir: _dir, ...state } = plugin;
  return state;
}
