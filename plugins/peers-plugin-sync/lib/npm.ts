// Installing a received plugin's dependencies with the npm bb ships, the way bb
// does for a Git install: bb's own executable runs npm's CLI script, so
// neither Node nor npm has to be on PATH. Falls back to npm on PATH.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, sep } from "node:path";

const INSTALL_TIMEOUT_MS = 10 * 60_000;
const OUTPUT_TAIL = 4000;

export interface NpmRunner {
  /** The executable that runs npm's CLI script, or "npm" for the one on PATH. */
  node: string;
  /** npm's CLI script, or null for the npm on PATH. */
  cli: string | null;
}

/** An unpacked copy beside an asar archive, which a child process can read. */
function unpacked(path: string): string {
  const marker = `app.asar${sep}`;
  if (!path.includes(marker)) return path;
  const candidate = path.replace(marker, `app.asar.unpacked${sep}`);
  return existsSync(candidate) ? candidate : path;
}

function candidates(): string[] {
  const found: string[] = [];
  // The npm bb resolves from its own code.
  const mains = [process.argv[1], (globalThis as { require?: { main?: { filename?: string } } }).require?.main?.filename];
  for (const main of mains) {
    if (typeof main !== "string" || main.length === 0) continue;
    try {
      const resolved = createRequire(main).resolve("npm/package.json");
      found.push(join(dirname(resolved), "bin", "npm-cli.js"));
    } catch {
      // not beside this entry
    }
  }
  // bb's desktop app keeps it in its resources.
  const resources = (process as { resourcesPath?: string }).resourcesPath;
  if (typeof resources === "string") {
    found.push(join(resources, "app.asar.unpacked", "node_modules", "npm", "bin", "npm-cli.js"));
    found.push(join(resources, "app", "node_modules", "npm", "bin", "npm-cli.js"));
  }
  // A plain Node install that runs bb.
  const runtime = dirname(process.execPath);
  found.push(join(runtime, "node_modules", "npm", "bin", "npm-cli.js"));
  found.push(join(runtime, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"));
  return found.map(unpacked);
}

let memo: NpmRunner | null | undefined;

export function findNpm(): NpmRunner | null {
  if (memo !== undefined) return memo;
  const cli = candidates().find((path) => existsSync(path));
  memo = cli !== undefined ? { node: process.execPath, cli } : null;
  return memo;
}

/** How npm runs here, for the status page. */
export function describeNpm(): { text: string; ok: boolean } {
  const runner = findNpm();
  if (runner === null) return { text: "bb's own npm was not found; npm on PATH is tried", ok: false };
  return { text: `${runner.cli} (run by ${runner.node})`, ok: true };
}

/** Whether the package declares anything to install. */
export function declaresDependencies(manifest: unknown): boolean {
  if (typeof manifest !== "object" || manifest === null) return false;
  const record = manifest as Record<string, unknown>;
  return ["dependencies", "devDependencies"].some((key) => {
    const value = record[key];
    return typeof value === "object" && value !== null && Object.keys(value).length > 0;
  });
}

/**
 * `npm install` in `dir`, development dependencies included (a folder plugin
 * builds from what is installed), lifecycle scripts never run.
 */
export function npmInstall(dir: string, signal?: AbortSignal): Promise<void> {
  const runner = findNpm();
  const args = ["install", "--include=dev", "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error"];
  const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: "1", npm_config_update_notifier: "false" };
  delete env.NODE_ENV;
  const command = runner === null ? "npm" : runner.node;
  const commandArgs = runner === null || runner.cli === null ? args : [runner.cli, ...args];
  return new Promise((resolve, reject) => {
    const child = spawn(command, commandArgs, {
      cwd: dir,
      env,
      windowsHide: true,
      shell: runner === null && process.platform === "win32",
    });
    let output = "";
    const keep = (chunk: Buffer) => {
      output = (output + chunk.toString("utf8")).slice(-OUTPUT_TAIL);
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    const timer = setTimeout(() => child.kill("SIGKILL"), INSTALL_TIMEOUT_MS);
    const abort = () => child.kill("SIGKILL");
    signal?.addEventListener("abort", abort, { once: true });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new Error(`could not run npm: ${error.message}`));
    });
    child.on("close", (code, killed) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (code === 0) resolve();
      else reject(new Error(`npm install failed (${code ?? killed}): ${output.trim().slice(-1500) || "no output"}`));
    });
  });
}
