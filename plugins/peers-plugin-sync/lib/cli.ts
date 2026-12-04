// `bb peers-plugin-sync`: what each connected computer has against this one,
// and syncing from the command line, for agents and scripts.
import { cliCommand, defineCli, PluginCliError, type BbPluginApi } from "@get-bb/plugin-sdk";
import type { PlanItem } from "./plan";
import type { Job, Machine, Syncer } from "./sync";

const WAIT_MS = 9 * 60_000;
const WAIT_POLL_MS = 1_000;

function versionText(item: PlanItem): string {
  const here = item.local === null ? null : `here ${item.local.version} (${item.local.kind === "path" ? "folder" : item.local.source})`;
  const there =
    item.remote === null
      ? null
      : `there ${item.remote.version} (${item.remote.kind === "path" ? (item.remote.digest === null ? "its own folder" : "synced copy") : item.remote.source})`;
  return [here, there].filter((part) => part !== null).join(" · ");
}

function machineText(machine: Machine, installCommand: string): string {
  const lines: string[] = [];
  if (machine.state !== "ready") {
    lines.push(`${machine.label}: ${machine.state} — ${machine.message ?? ""}`);
    if (machine.state === "missing") lines.push(`  Install it there with: ${installCommand}`);
    return lines.join("\n");
  }
  lines.push(`${machine.label} (Peers Plugin Sync ${machine.version ?? "?"}${machine.npmOk === false ? `; ${machine.npm}` : ""})`);
  const width = Math.max(8, ...machine.items.map((item) => item.pluginId.length));
  for (const item of machine.items) {
    const note = item.note === null ? "" : ` [${item.note}]`;
    lines.push(`  ${item.action.padEnd(11)} ${item.pluginId.padEnd(width)}  ${versionText(item)}${note}`);
  }
  return lines.join("\n");
}

function jobText(job: Job): string {
  const lines = [
    `Sync ${job.id} (${job.trigger}): ${job.state}${job.finishedAt !== null ? "" : " …"}`,
    ...job.errors.map((error) => `  ${error.label}: ${error.message}`),
  ];
  if (job.items.length === 0 && job.errors.length === 0) lines.push("  Nothing to sync: every computer has the same plugins.");
  for (const item of job.items) {
    const replace = item.replaceable ? ` (bb peers-plugin-sync push --machine "${item.label}" --plugin ${item.pluginId} --replace ${item.pluginId} replaces it)` : "";
    lines.push(`  ${item.state.padEnd(8)} ${item.label} · ${item.action} ${item.pluginId}${item.message ? ` — ${item.message}` : ""}${replace}`);
  }
  return lines.join("\n");
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

export function registerCli(bb: BbPluginApi, syncer: Syncer): void {
  bb.cli.register(
    defineCli({
      name: "peers-plugin-sync",
      summary: "Bring the plugins of the bb on your other computers connected through Peers in line with this bb's",
      commands: {
        status: cliCommand({
          summary: "What each connected computer has against this computer's plugins, and what syncing would do",
          options: { json: { type: "boolean", description: "Emit machine-readable JSON" } },
          async run(input) {
            const status = await syncer.status(true);
            if (input.options.json) return { exitCode: 0, stdout: `${JSON.stringify(status, null, 2)}\n` };
            if (!status.peers) return { exitCode: 0, stdout: "Peers is not installed here, so no other computer is connected.\n" };
            if (status.machines.length === 0) return { exitCode: 0, stdout: "No computer is connected through Peers.\n" };
            const text = status.machines.map((machine) => machineText(machine, status.installCommand)).join("\n\n");
            return { exitCode: 0, stdout: `${text}\n` };
          },
        }),
        push: cliCommand({
          summary: "Sync every connected computer, or one, to this computer's plugins now, and wait for the result",
          options: {
            machine: {
              type: "string",
              aliases: ["server", "computer", "to"],
              description: "Only this computer: its name (or part of it) or its Peers server id",
            },
            plugin: {
              type: "string",
              repeatable: true,
              split: ",",
              aliases: ["plugins", "only"],
              description: "Only these plugin ids (repeat or separate with commas)",
            },
            replace: {
              type: "string",
              repeatable: true,
              split: ",",
              description:
                "Plugin ids a computer has from another kind of source to replace with this computer's (bb removes their settings there first)",
            },
            "no-wait": { type: "boolean", description: "Start the sync and print its id without waiting" },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run(input, ctx) {
            let serverId: string | null = null;
            if (input.options.machine !== undefined) {
              const wanted = input.options.machine.toLowerCase();
              const status = await syncer.status(false);
              const match =
                status.machines.find((machine) => machine.serverId === input.options.machine) ??
                status.machines.find((machine) => machine.label.toLowerCase() === wanted) ??
                status.machines.find((machine) => machine.label.toLowerCase().includes(wanted));
              if (match === undefined) {
                throw new PluginCliError(`no connected computer matches "${input.options.machine}"`, {
                  code: "machine_not_found",
                  hint: "Run `bb peers-plugin-sync status` to list the connected computers.",
                });
              }
              serverId = match.serverId;
            }
            const plugins = input.options.plugin ?? [];
            const { jobId, done } = syncer.start({
              serverId,
              pluginIds: plugins.length > 0 ? plugins : null,
              replace: input.options.replace ?? [],
              trigger: "manual",
            });
            if (input.options["no-wait"]) {
              return { exitCode: 0, stdout: input.options.json ? `${JSON.stringify({ jobId })}\n` : `Started sync ${jobId}.\n` };
            }
            const job = await Promise.race([done, sleep(WAIT_MS, ctx.signal).then(() => null)]);
            if (job === null) {
              const running = syncer.current();
              const text = `Still syncing (${jobId}); run \`bb peers-plugin-sync job\` to follow it.\n`;
              return { exitCode: 0, stdout: input.options.json ? `${JSON.stringify(running)}\n` : text };
            }
            const failed = job.state === "failed";
            return { exitCode: failed ? 1 : 0, stdout: input.options.json ? `${JSON.stringify(job, null, 2)}\n` : `${jobText(job)}\n` };
          },
        }),
        job: cliCommand({
          summary: "The sync running now, or the last one",
          options: {
            wait: { type: "boolean", description: "Wait for a running sync to finish" },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run(input, ctx) {
            let job = syncer.current() ?? (await syncer.lastJob());
            if (input.options.wait) {
              const deadline = Date.now() + WAIT_MS;
              while (syncer.current() !== null && Date.now() < deadline && ctx.signal?.aborted !== true) {
                await sleep(WAIT_POLL_MS, ctx.signal);
              }
              job = syncer.current() ?? (await syncer.lastJob());
            }
            if (job === null) return { exitCode: 0, stdout: input.options.json ? "null\n" : "No sync has run yet.\n" };
            return { exitCode: 0, stdout: input.options.json ? `${JSON.stringify(job, null, 2)}\n` : `${jobText(job)}\n` };
          },
        }),
      },
    }),
  );
}
