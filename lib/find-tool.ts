// Finding command-line tools from processes bb started, which often lack the
// user's shell PATH.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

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
