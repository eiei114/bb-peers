// Still frames from a video, so an agent on the peer can see what a video
// shows even when it cannot play it (Claude Code's Read takes images, not
// video, and the peer may not let it run ffmpeg). Uses this machine's ffmpeg;
// without one the video is sent as it is.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, extname, join } from "node:path";

const VIDEO_EXTENSIONS = new Set([".mp4", ".m4v", ".mov", ".webm", ".mkv", ".avi", ".wmv", ".mpg", ".mpeg", ".3gp"]);
const MIN_FRAMES = 3;
const MAX_FRAMES = 8;
const SECONDS_PER_FRAME = 10;
const MAX_WIDTH = 1280;
const TOOL_TIMEOUT_MS = 30_000;

export interface VideoFrame {
  name: string;
  mimeType: "image/jpeg";
  dataBase64: string;
  atSeconds: number;
}

export interface VideoFrames {
  frames: VideoFrame[];
  /** A line for the agent saying what the frames are. */
  note: string;
}

/** A file name without the suffix bb adds when it stores an upload ("clip-1796298985137-ayti5m.mp4" → "clip.mp4"). */
export function displayName(storedName: string): string {
  return storedName.replace(/-\d{13}-[a-z0-9]{6}(?=\.[^.]+$|$)/u, "");
}

export function isVideo(name: string, mimeType?: string | null): boolean {
  if (typeof mimeType === "string" && mimeType.toLowerCase().startsWith("video/")) return true;
  return VIDEO_EXTENSIONS.has(extname(name).toLowerCase());
}

/**
 * Where a tool lives: on the PATH of `env` (the user's shell environment when
 * bb passes one; bb's own processes often start without it), else in the
 * usual package-manager folders.
 */
export function findTool(name: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const pathValue = env.PATH ?? env.Path ?? process.env.PATH ?? "";
  const home = homedir();
  const dirs = [
    ...pathValue.split(delimiter),
    ...(process.platform === "win32"
      ? [
          join(home, "scoop", "shims"),
          join(env.LOCALAPPDATA ?? join(home, "AppData", "Local"), "Microsoft", "WinGet", "Links"),
          "C:\\ProgramData\\chocolatey\\bin",
        ]
      : ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", join(home, ".local", "bin")]),
  ].filter((dir) => dir !== "");
  const names = process.platform === "win32" ? [`${name}.exe`, name] : [name];
  for (const dir of dirs) {
    for (const file of names) {
      const candidate = join(dir, file);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function run(command: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: TOOL_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(String(stdout));
    });
  });
}

async function durationOf(ffprobe: string | null, path: string): Promise<number | null> {
  if (ffprobe === null) return null;
  try {
    const out = await run(ffprobe, [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "default=noprint_wrappers=1:nokey=1",
      path,
    ]);
    const seconds = Number.parseFloat(out.trim());
    return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
  } catch {
    return null;
  }
}

/** Evenly spaced moments: one per ten seconds, at least three, at most eight. */
function momentsFor(duration: number | null): number[] {
  if (duration === null) return [0];
  const count = Math.min(MAX_FRAMES, Math.max(MIN_FRAMES, Math.ceil(duration / SECONDS_PER_FRAME)));
  return Array.from({ length: count }, (_, index) => (duration * (index + 0.5)) / count);
}

function seconds(value: number): string {
  return `${value.toFixed(value < 10 ? 1 : 0)}s`;
}

/**
 * Up to eight JPEG frames from the video at `path`, or null when this machine
 * has no ffmpeg or the file does not decode. `name` is the video's display
 * name; `env` is the environment to find ffmpeg in.
 */
export async function extractVideoFrames(
  path: string,
  name: string,
  workDir: string,
  env?: NodeJS.ProcessEnv,
): Promise<VideoFrames | null> {
  const ffmpeg = findTool("ffmpeg", env);
  if (ffmpeg === null) return null;
  let dir: string | null = null;
  try {
    dir = await mkdtemp(join(workDir, "peers-frames-"));
    const duration = await durationOf(findTool("ffprobe", env), path);
    const base = name.replace(/\.[^.]+$/u, "") || "video";
    const frames: VideoFrame[] = [];
    for (const [index, at] of momentsFor(duration).entries()) {
      const out = join(dir, `frame-${index + 1}.jpg`);
      try {
        await run(ffmpeg, [
          "-v",
          "error",
          "-y",
          "-ss",
          at.toFixed(3),
          "-i",
          path,
          "-frames:v",
          "1",
          "-vf",
          `scale='min(${MAX_WIDTH},iw)':-2`,
          "-q:v",
          "3",
          out,
        ]);
        const bytes = await readFile(out);
        if (bytes.length === 0) continue;
        frames.push({
          name: `${base}-frame-${index + 1}-${seconds(at)}.jpg`,
          mimeType: "image/jpeg",
          dataBase64: bytes.toString("base64"),
          atSeconds: at,
        });
      } catch {
        // a frame past the end or an unreadable moment: skip it
      }
    }
    if (frames.length === 0) return null;
    const length = duration === null ? "" : ` (${seconds(duration)} long)`;
    const note =
      `[Peers attached ${frames.length} still frame${frames.length === 1 ? "" : "s"} from ${name}${length}, ` +
      `taken at ${frames.map((frame) => seconds(frame.atSeconds)).join(", ")}. The video itself is attached too.]`;
    return { frames, note };
  } catch {
    return null;
  } finally {
    if (dir !== null) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
