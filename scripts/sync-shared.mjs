// Copy shared/*.ts into each plugin's lib/shared/. bb refuses a plugin whose
// sources import from outside its own directory, so each plugin carries a
// copy; shared/ is the one to edit. `--check` fails when a copy differs.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const PLUGINS = ["peers", "peers-line", "peers-plugin-sync"];
const check = process.argv.includes("--check");

const sources = readdirSync(join(root, "shared")).filter((name) => name.endsWith(".ts"));
const stale = [];

for (const plugin of PLUGINS) {
  const dir = join(root, "plugins", plugin, "lib", "shared");
  if (!check) mkdirSync(dir, { recursive: true });
  for (const name of sources) {
    const header = `// Copied from shared/${name} by scripts/sync-shared.mjs. Edit that file, then run npm run sync-shared.\n`;
    const want = header + readFileSync(join(root, "shared", name), "utf8");
    const target = join(dir, name);
    const have = existsSync(target) ? readFileSync(target, "utf8") : null;
    if (have === want) continue;
    if (check) stale.push(`plugins/${plugin}/lib/shared/${name}`);
    else writeFileSync(target, want);
  }
  // A file removed from shared/ goes from the copies too.
  if (existsSync(dir)) {
    for (const name of readdirSync(dir)) {
      if (sources.includes(name)) continue;
      if (check) stale.push(`plugins/${plugin}/lib/shared/${name} (not in shared/)`);
      else rmSync(join(dir, name));
    }
  }
}

if (stale.length > 0) {
  console.error(`Out of date with shared/ (run npm run sync-shared):\n  ${stale.join("\n  ")}`);
  process.exit(1);
}
if (!check) console.log(`Copied ${sources.length} shared file(s) into ${PLUGINS.length} plugins.`);
