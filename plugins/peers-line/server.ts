// Peers Line's backend keeps snoozes: a snoozed thread is archived (settled)
// until its time, then this unarchives it so it comes back to the top of the
// list. Everything else the list reads from bb's sidebar data in the app and,
// for other computers, from the Peers plugin.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { SNOOZES_CHANGED, rpcContract, type Snooze } from "./contract";
import { languageSetting } from "../../shared/language";
import type { PeersInput } from "./lib/peers";

const PREFIX = "snooze:";
const TICK_MS = 30_000;
/** How long a woken snooze is remembered, so the list can show it woke. */
const WOKE_KEEP_MS = 12 * 60 * 60_000;

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export default function plugin(bb: BbPluginApi) {
  // Settings → Plugins → Peers Line. The app reads it.
  bb.settings.define({ language: languageSetting });

  async function all(): Promise<Snooze[]> {
    const keys = await bb.storage.kv.list(PREFIX);
    const found = await Promise.all(keys.map((key) => bb.storage.kv.get<Snooze>(key)));
    return found.filter((snooze): snooze is Snooze => snooze !== undefined);
  }

  function changed(): void {
    try {
      bb.realtime.publish(SNOOZES_CHANGED, {});
    } catch {
      // best effort
    }
  }

  async function wake(snooze: Snooze): Promise<void> {
    const jobs: Promise<unknown>[] = [];
    if (snooze.target.localThreadId !== null) {
      jobs.push(bb.sdk.threads.unarchive({ threadId: snooze.target.localThreadId }));
    }
    if (snooze.target.peer !== null) {
      jobs.push(
        bb.sdk.plugins.callRpc({
          pluginId: "peers",
          method: "thread_archive",
          input: { ...snooze.target.peer, archived: false } satisfies PeersInput<"thread_archive"> as never,
          outputSchema: z.object({ ok: z.boolean() }),
        }),
      );
    }
    const results = await Promise.allSettled(jobs);
    const failed = results.find((result) => result.status === "rejected");
    if (failed !== undefined) {
      // A peer that is asleep: try again on the next tick.
      throw (failed as PromiseRejectedResult).reason;
    }
  }

  async function tick(): Promise<void> {
    const now = Date.now();
    let woke = false;
    for (const snooze of await all()) {
      if (snooze.wokeAt === null && snooze.until <= now) {
        try {
          await wake(snooze);
          await bb.storage.kv.set(PREFIX + snooze.key, { ...snooze, wokeAt: now } satisfies Snooze);
          woke = true;
        } catch (cause) {
          bb.log.warn(`Peers Line could not wake a snoozed thread: ${errorText(cause)}`);
        }
      } else if (snooze.wokeAt !== null && now - snooze.wokeAt > WOKE_KEEP_MS) {
        await bb.storage.kv.delete(PREFIX + snooze.key);
      }
    }
    if (woke) changed();
  }

  bb.rpc.register(rpcContract, {
    snoozes_list: async () => ({ snoozes: await all() }),
    snooze_set: async ({ key, until, target }) => {
      await bb.storage.kv.set(PREFIX + key, { key, until, target, wokeAt: null } satisfies Snooze);
      changed();
      return { ok: true };
    },
    snooze_clear: async ({ key }) => {
      await bb.storage.kv.delete(PREFIX + key);
      changed();
      return { ok: true };
    },
  });

  bb.background.service("wake-snoozed", {
    async start(signal) {
      while (!signal.aborted) {
        await tick().catch(() => undefined);
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, TICK_MS);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
      }
    },
  });
}
