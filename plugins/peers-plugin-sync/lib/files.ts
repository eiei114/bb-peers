// A folder plugin's files, each with its SHA-256: the ones git keeps (tracked,
// or new and not ignored) when the folder is in a repository, else every file
// but dependencies and build output. Paths use forward slashes.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export interface FileEntry {
  path: string;
  sha256: string;
  size: number;
}

export interface FolderManifest {
  files: FileEntry[];
  /** One hash for the whole set, the same on every computer for the same files. */
  digest: string;
  /** Files left out: too large, or past the file limit. */
  skipped: string[];
}

const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_FILES = 5000;
/** Never sent: the computer that receives installs dependencies and bb builds. */
const SKIP_ANYWHERE = new Set(["node_modules", ".git"]);
const SKIP_TOP = new Set(["dist"]);
const SKIP_NAMES = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);

export function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

export function digestOf(files: readonly { path: string; sha256: string }[]): string {
  const lines = [...files]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((file) => `${file.path}\0${file.sha256}\n`);
  return sha256(lines.join(""));
}

function keep(path: string): boolean {
  const parts = path.split("/");
  if (parts.some((part) => SKIP_ANYWHERE.has(part))) return false;
  if (SKIP_TOP.has(parts[0])) return false;
  return !SKIP_NAMES.has(parts[parts.length - 1]);
}

/** Tracked and new, not ignored, files under `dir`, relative to it; null outside a repository. */
function gitFiles(dir: string): Promise<string[] | null> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-C", dir, "ls-files", "-co", "--exclude-standard", "-z"],
      { maxBuffer: 32 * 1024 * 1024, windowsHide: true },
      (error, stdout) => resolve(error ? null : stdout.split("\0").filter((path) => path.length > 0)),
    );
  });
}

async function walk(dir: string, prefix = ""): Promise<string[]> {
  const out: string[] = [];
  const entries = await readdir(prefix === "" ? dir : join(dir, ...prefix.split("/")), { withFileTypes: true });
  for (const entry of entries) {
    const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (!keep(path)) continue;
    if (entry.isDirectory()) out.push(...(await walk(dir, path)));
    else if (entry.isFile()) out.push(path);
    if (out.length > MAX_FILES) break;
  }
  return out;
}

/** Hashes by file, reused while the size and modified time stay the same. */
const cache = new Map<string, { size: number; mtimeMs: number; sha256: string }>();

export async function folderManifest(dir: string): Promise<FolderManifest> {
  const listed = (await gitFiles(dir)) ?? (await walk(dir));
  const files: FileEntry[] = [];
  const skipped: string[] = [];
  for (const path of [...new Set(listed)].filter(keep).sort()) {
    if (files.length >= MAX_FILES) {
      skipped.push(path);
      continue;
    }
    const absolute = join(dir, ...path.split("/"));
    let info;
    try {
      info = await lstat(absolute);
    } catch {
      continue; // tracked, but deleted from the folder
    }
    if (!info.isFile()) continue; // links and the like
    if (info.size > MAX_FILE_BYTES) {
      skipped.push(path);
      continue;
    }
    const hit = cache.get(absolute);
    let hash: string;
    if (hit !== undefined && hit.size === info.size && hit.mtimeMs === info.mtimeMs) {
      hash = hit.sha256;
    } else {
      hash = sha256(await readFile(absolute));
      cache.set(absolute, { size: info.size, mtimeMs: info.mtimeMs, sha256: hash });
    }
    files.push({ path, sha256: hash, size: info.size });
  }
  return { files, digest: digestOf(files), skipped };
}
