// Peers Line's backend keeps snoozes and open threads.
//
// A snoozed thread is archived (settled) until its time, then this
// unarchives it so it comes back to the top of the list.
//
// A settled or snoozed thread someone opens is unarchived while it is open,
// since bb takes no messages in an archived thread, and the list keeps it
// where it was. A message or an answer takes it out of there; leaving it
// untouched archives it again. Leaving a thread that finished and was read
// settles it, when automatic settling is on (it is off by default: an answer
// read can still wait for a reply or a go-ahead); one with work still running
// in the background (agents, commands, workflows) is not finished.
//
// A settled thread that starts working again on its own (a background task
// finished and woke its agent) or answers is unarchived, so it comes back to
// the list instead of working, and answering, inside Settled.
//
// Everything else the list reads from bb's sidebar data in the app and, for
// other computers, from the Peers plugin.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { SNOOZES_CHANGED, rpcContract, type Hold, type Snooze } from "./contract";
import { languageSetting } from "./lib/shared/language";
import type { PeersInput } from "./lib/peers";

const PREFIX = "snooze:";
/** An open thread: `view:<thread id>`. */
const VIEW = "view:";
/** When a thread was un-settled or woken by hand: `kept:<thread id>`. */
const KEPT = "kept:";
const TICK_MS = 30_000;
/** How long a woken snooze is remembered, so the list can show it woke. */
const WOKE_KEEP_MS = 12 * 60 * 60_000;
/** How long a viewer counts without renewing (the app renews well inside it). */
const LEASE_MS = 3 * 60_000;
/** A kept mark older than this is dropped. */
const KEPT_MAX_MS = 30 * 24 * 60 * 60_000;
const PEERS_PLUGIN_ID = "peers";
const PEERS_PROVIDER_ID = "peers";
const BUSY: ReadonlySet<string> = new Set(["starting", "active", "stopping"]);
/** How many of the latest settled threads each tick checks for work that started after settling. */
const RECENT_SETTLED = 50;

const autoSettleSetting = {
  type: "boolean" as const,
  label: "Settle finished threads",
  description:
    "Move a thread to Settled when you leave it after reading what it finished and nothing it started runs in the background. A message to it, or its next answer, brings it back. Off by default: an answer you have read can still be waiting for your reply or go-ahead.",
  // Off: leaving a thread after reading it does not say you are done with it.
  default: false,
};

type Target = Snooze["target"];

/** The fields of a thread (from `threads.get`, `threads.list` or an event) that bringing one back reads. */
interface ThreadState {
  id: string;
  providerId: string;
  archivedAt: number | null;
  deletedAt: number | null;
  pinnedAt: number | null;
  parentThreadId: string | null;
}

interface View {
  threadId: string;
  /** Each viewer and until when it counts. */
  viewers: Record<string, number>;
  /** Set while a settled or snoozed thread is open: unarchived and still listed there. */
  hold: (Omit<Hold, "key"> & { target: Target }) | null;
  openedAt: number;
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export default function plugin(bb: BbPluginApi) {
  // Settings → Plugins → Peers Line. The app reads the language.
  const settings = bb.settings.define({ language: languageSetting, autoSettle: autoSettleSetting });
  const kv = bb.storage.kv;

  // Views change from several requests at once; each read-modify-write runs alone.
  let lock: Promise<unknown> = Promise.resolve();
  function serial<T>(job: () => Promise<T>): Promise<T> {
    const run = lock.then(job, job);
    lock = run.catch(() => undefined);
    return run;
  }

  async function all(): Promise<Snooze[]> {
    const keys = await kv.list(PREFIX);
    const found = await Promise.all(keys.map((key) => kv.get<Snooze>(key)));
    return found.filter((snooze): snooze is Snooze => snooze !== undefined);
  }

  async function views(): Promise<View[]> {
    const keys = await kv.list(VIEW);
    const found = await Promise.all(keys.map((key) => kv.get<View>(key)));
    return found.filter((view): view is View => view !== undefined);
  }

  function changed(): void {
    try {
      bb.realtime.publish(SNOOZES_CHANGED, {});
    } catch {
      // best effort
    }
  }

  /** Archive or unarchive a thread here and, for one opened from a peer, there. */
  async function setArchived(target: Target, archived: boolean): Promise<void> {
    const jobs: Promise<unknown>[] = [];
    const threadId = target.localThreadId;
    if (threadId !== null) {
      jobs.push(archived ? bb.sdk.threads.archive({ threadId }) : bb.sdk.threads.unarchive({ threadId }));
    }
    if (target.peer !== null) {
      jobs.push(
        bb.sdk.plugins.callRpc({
          pluginId: PEERS_PLUGIN_ID,
          method: "thread_archive",
          input: { ...target.peer, archived } satisfies PeersInput<"thread_archive"> as never,
          outputSchema: z.object({ ok: z.boolean() }),
        }),
      );
    }
    const results = await Promise.allSettled(jobs);
    const failed = results.find((result) => result.status === "rejected");
    if (failed !== undefined) throw (failed as PromiseRejectedResult).reason;
  }

  /** What settling a thread here acts on: it, and the peer thread it follows. Null when that peer thread is unknown. */
  async function targetOf(thread: { id: string; providerId: string }): Promise<Target | null> {
    if (thread.providerId !== PEERS_PROVIDER_ID) return { localThreadId: thread.id, peer: null };
    try {
      const { targets } = await bb.sdk.plugins.callRpc({
        pluginId: PEERS_PLUGIN_ID,
        method: "thread_targets",
        input: { threadIds: [thread.id] } satisfies PeersInput<"thread_targets"> as never,
        outputSchema: z.object({
          targets: z.record(
            z.string(),
            z.looseObject({ serverId: z.string(), remoteThreadId: z.string().nullable() }).nullable(),
          ),
        }),
      });
      const found = targets[thread.id];
      if (found === null || found === undefined || found.remoteThreadId === null) return null;
      return { localThreadId: thread.id, peer: { serverId: found.serverId, threadId: found.remoteThreadId } };
    } catch {
      return null;
    }
  }

  async function threadOf(threadId: string) {
    try {
      return await bb.sdk.threads.get({ threadId });
    } catch {
      return null;
    }
  }

  /**
   * Whether a thread still runs something in the background: agents, commands
   * or workflows. Its turn can be over while they run, and when one finishes
   * the agent starts again. `threads.get` counts only agents, so this reads
   * the list row.
   */
  async function runsInBackground(threadId: string): Promise<boolean> {
    try {
      const [row] = await bb.sdk.threads.list({ threadIds: [threadId], limit: 1 });
      if (row === undefined) return false;
      const { activeBackgroundAgentCount, activeBackgroundCommandCount, activeWorkflowCount } = row.activity;
      return activeBackgroundAgentCount + activeBackgroundCommandCount + activeWorkflowCount > 0;
    } catch {
      // Unknown: leave the thread where it is rather than settle one that may still be working.
      return true;
    }
  }

  /**
   * A settled thread working or answering again comes back to the list, as a
   * message to it does. A snoozed one keeps its time, a pinned one the list
   * brings back itself, and a child thread follows its parent.
   */
  async function bringBack(thread: ThreadState): Promise<void> {
    if (thread.archivedAt === null || thread.deletedAt !== null) return;
    if (thread.pinnedAt !== null || thread.parentThreadId !== null) return;
    const snooze = await kv.get<Snooze>(PREFIX + thread.id);
    if (snooze !== undefined && snooze.wokeAt === null) return;
    const target = await targetOf(thread);
    // A Peers thread follows its peer thread's settled state; unknown, leave it.
    if (target === null) return;
    await setArchived(target, false).catch((cause: unknown) =>
      bb.log.warn(`Peers Line could not bring back a settled thread that is working: ${errorText(cause)}`),
    );
  }

  /**
   * The settled threads that started working or answered after they were
   * settled, for the ones the `thread.active` event missed: a turn that started
   * while this plugin restarted, or a settle that raced a new turn.
   */
  async function bringBackStarted(): Promise<void> {
    const threads = await bb.sdk.threads.list({ archived: true, limit: RECENT_SETTLED });
    for (const thread of threads) {
      if (thread.archivedAt === null) continue;
      const answered = thread.latestAttentionAt > thread.archivedAt;
      const started = BUSY.has(thread.status) && thread.statusChangedAt > thread.archivedAt;
      if (answered || started) await bringBack(thread);
    }
  }

  /** A thread left (or no longer watched): put a held one back, or settle a finished one. */
  async function finish(view: View, left: boolean): Promise<void> {
    const thread = await threadOf(view.threadId);
    if (thread === null) return;
    const busy =
      BUSY.has(thread.status) || thread.queuedMessageCount > 0 || (await runsInBackground(view.threadId));
    const hold = view.hold;
    if (hold !== null) {
      const touched = busy || thread.latestAttentionAt > hold.since;
      // Pinned while open: a pinned thread stays in the list.
      if (!touched && thread.pinnedAt !== null) {
        if (hold.section === "snoozed") await kv.delete(PREFIX + view.threadId);
        return;
      }
      if (!touched) {
        if (hold.section === "snoozed") {
          const snooze = await kv.get<Snooze>(PREFIX + view.threadId);
          // It woke while open: it belongs in the list now.
          if (snooze === undefined || snooze.wokeAt !== null) return;
        }
        await setArchived(hold.target, true).catch((cause: unknown) =>
          bb.log.warn(`Peers Line could not settle a thread again: ${errorText(cause)}`),
        );
        return;
      }
      // Answered or written to: it is back in the list, its snooze done with.
      if (hold.section === "snoozed") await kv.delete(PREFIX + view.threadId);
    }
    if (!left || busy) return;
    if (!(await settings.get()).autoSettle) return;
    if (thread.archivedAt !== null || thread.pinnedAt !== null || thread.parentThreadId !== null) return;
    if (thread.status === "error") return;
    // Settle only what was read: an answer that came after you left stays as Done.
    if (thread.lastReadAt === null || thread.lastReadAt < thread.latestAttentionAt) return;
    const kept = await kv.get<number>(KEPT + view.threadId);
    if (kept !== undefined) {
      // Un-settled or woken by hand: it stays until it answers again.
      if (thread.latestAttentionAt <= kept) return;
      await kv.delete(KEPT + view.threadId);
    }
    const target = await targetOf(thread);
    // A Peers thread whose peer thread is unknown cannot be settled there, and
    // the list follows the peer, so leave it.
    if (target === null) return;
    await setArchived(target, true).catch((cause: unknown) =>
      bb.log.warn(`Peers Line could not settle a finished thread: ${errorText(cause)}`),
    );
  }

  async function finishAll(ended: View[], left: boolean): Promise<void> {
    if (ended.length === 0) return;
    await Promise.all(ended.map((view) => finish(view, left).catch(() => undefined)));
    changed();
  }

  async function tick(): Promise<void> {
    const now = Date.now();
    let woke = false;
    for (const snooze of await all()) {
      if (snooze.wokeAt === null && snooze.until <= now) {
        try {
          await setArchived(snooze.target, false);
          await kv.set(PREFIX + snooze.key, { ...snooze, wokeAt: now } satisfies Snooze);
          // Opening and leaving it without an answer does not settle it again.
          await kv.set(KEPT + snooze.key, now);
          woke = true;
        } catch (cause) {
          // A peer that is asleep: try again on the next tick.
          bb.log.warn(`Peers Line could not wake a snoozed thread: ${errorText(cause)}`);
        }
      } else if (snooze.wokeAt !== null && now - snooze.wokeAt > WOKE_KEEP_MS) {
        await kv.delete(PREFIX + snooze.key);
      }
    }
    if (woke) changed();

    // Viewers that stopped renewing (a closed window, a sleeping computer).
    const expired = await serial(async () => {
      const out: View[] = [];
      for (const view of await views()) {
        const viewers = Object.fromEntries(Object.entries(view.viewers).filter(([, until]) => until > now));
        if (Object.keys(viewers).length > 0) {
          if (Object.keys(viewers).length !== Object.keys(view.viewers).length) {
            await kv.set(VIEW + view.threadId, { ...view, viewers } satisfies View);
          }
          continue;
        }
        await kv.delete(VIEW + view.threadId);
        out.push(view);
      }
      return out;
    });
    await finishAll(expired, false);

    await bringBackStarted().catch((cause: unknown) =>
      bb.log.warn(`Peers Line could not check settled threads for new work: ${errorText(cause)}`),
    );

    for (const key of await kv.list(KEPT)) {
      const at = await kv.get<number>(key);
      if (at === undefined || now - at > KEPT_MAX_MS) await kv.delete(key);
    }
  }

  bb.rpc.register(rpcContract, {
    holds_list: async () => ({
      holds: (await views()).flatMap((view) =>
        view.hold === null
          ? []
          : [{ key: view.threadId, section: view.hold.section, settledAt: view.hold.settledAt, since: view.hold.since }],
      ),
    }),
    view_start: async ({ threadId, viewer }) => {
      const thread = await threadOf(threadId);
      if (thread === null) return { ok: false };
      const now = Date.now();
      // A pinned thread is never settled: open it for good, not held.
      const pinned = thread.pinnedAt !== null;
      const settled = pinned ? null : thread.archivedAt;
      // Resolved before taking the lock: it may ask a peer.
      const target = thread.archivedAt === null ? null : await targetOf(thread);
      if (pinned && thread.archivedAt !== null) {
        await setArchived(target ?? { localThreadId: threadId, peer: null }, false).catch((cause: unknown) =>
          bb.log.warn(`Peers Line could not open a pinned thread: ${errorText(cause)}`),
        );
        changed();
      }
      const held = await serial(async () => {
        const view: View = (await kv.get<View>(VIEW + threadId)) ?? {
          threadId,
          viewers: {},
          hold: null,
          openedAt: now,
        };
        view.viewers[viewer] = now + LEASE_MS;
        // Archived again while open (bb's own Archive, another window): open it again.
        let opened: View["hold"] = settled === null ? null : view.hold;
        if (settled !== null && view.hold === null) {
          const snooze = await kv.get<Snooze>(PREFIX + threadId);
          const sleeping = snooze !== undefined && snooze.wokeAt === null;
          opened = {
            section: sleeping ? "snoozed" : "settled",
            settledAt: settled,
            since: now,
            target: target ?? (sleeping ? snooze.target : { localThreadId: threadId, peer: null }),
          };
          view.hold = opened;
        }
        await kv.set(VIEW + threadId, view);
        return opened;
      });
      if (held !== null) {
        // The list learns it is held before bb's data shows it unarchived.
        changed();
        await setArchived(held.target, false).catch((cause: unknown) =>
          bb.log.warn(`Peers Line could not open a settled thread: ${errorText(cause)}`),
        );
      }
      return { ok: true };
    },
    view_renew: async ({ threadId, viewer }) =>
      serial(async () => {
        const view = await kv.get<View>(VIEW + threadId);
        if (view === undefined || view.viewers[viewer] === undefined) return { ok: false };
        view.viewers[viewer] = Date.now() + LEASE_MS;
        await kv.set(VIEW + threadId, view);
        return { ok: true };
      }),
    view_end: async ({ threadId, viewer }) => {
      const ended = await serial(async () => {
        const view = await kv.get<View>(VIEW + threadId);
        if (view === undefined || view.viewers[viewer] === undefined) return null;
        delete view.viewers[viewer];
        const now = Date.now();
        if (Object.values(view.viewers).some((until) => until > now)) {
          await kv.set(VIEW + threadId, view);
          return null;
        }
        await kv.delete(VIEW + threadId);
        return view;
      });
      await finishAll(ended === null ? [] : [ended], true);
      return { ok: true };
    },
    keep: async ({ key }) => {
      await kv.set(KEPT + key, Date.now());
      const released = await serial(async () => {
        const view = await kv.get<View>(VIEW + key);
        if (view === undefined || view.hold === null) return null;
        await kv.set(VIEW + key, { ...view, hold: null } satisfies View);
        return view.hold;
      });
      if (released?.section === "snoozed") await kv.delete(PREFIX + key);
      changed();
      return { ok: true };
    },
    snoozes_list: async () => ({ snoozes: await all() }),
    snooze_set: async ({ key, until, target }) => {
      await kv.set(PREFIX + key, { key, until, target, wokeAt: null } satisfies Snooze);
      changed();
      return { ok: true };
    },
    snooze_clear: async ({ key }) => {
      await kv.delete(PREFIX + key);
      changed();
      return { ok: true };
    },
  });

  // A settled thread that starts a turn (a background task woke its agent, or
  // something sent it a message) comes back now, not after the next tick.
  bb.events.on("thread.active", async ({ thread }) => {
    await bringBack(thread);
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
