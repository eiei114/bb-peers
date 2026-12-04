// The RPC contract between server.ts and the list. app code imports types
// only; the schemas run at the wire boundary on the server.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export { SNOOZES_CHANGED } from "./lib/signal";

/** What a snooze archives now and unarchives when it wakes. */
export const snoozeTargetSchema = z.object({
  /** The thread on this computer (also set for a peer thread opened here). */
  localThreadId: z.string().nullable(),
  /** The thread on another computer, through Peers. */
  peer: z.object({ serverId: z.string(), threadId: z.string() }).nullable(),
});

export const snoozeSchema = z.object({
  /** The list row's key. */
  key: z.string().min(1).max(300),
  until: z.number(),
  target: snoozeTargetSchema,
  /** When it woke up; null while it sleeps. */
  wokeAt: z.number().nullable(),
});
export type Snooze = z.infer<typeof snoozeSchema>;

const keySchema = z.string().min(1).max(300);

/**
 * A settled or snoozed thread someone has open. bb takes no messages in an
 * archived thread, so it is unarchived while open and still listed where it
 * was; activity after `since` (a message, an answer) takes it out of there,
 * and leaving it untouched puts it back.
 */
export const holdSchema = z.object({
  /** The list row's key: the thread's id here. */
  key: keySchema,
  /** Where it stays listed while open. */
  section: z.enum(["settled", "snoozed"]),
  /** When it was settled, for the section's order (bb clears it while open). */
  settledAt: z.number(),
  /** When it was opened. */
  since: z.number(),
});
export type Hold = z.infer<typeof holdSchema>;

/** A thread pane showing a thread; `viewer` tells one pane (or window) from another. */
const viewSchema = z.object({ threadId: keySchema, viewer: z.string().min(1).max(100) });
const ok = z.object({ ok: z.boolean() });

export const rpcContract = defineRpcContract({
  holds_list: {
    input: z.null(),
    output: z.object({ holds: z.array(holdSchema) }),
  },
  /** A thread was opened. A settled or snoozed one is unarchived and held where it was. */
  view_start: { input: viewSchema, output: ok },
  /** Still open. `ok: false` when the server no longer counts this viewer: start again. */
  view_renew: { input: viewSchema, output: ok },
  /**
   * Left. A held thread untouched since it was opened is archived again; one
   * that finished and was read is settled when automatic settling is on.
   */
  view_end: { input: viewSchema, output: ok },
  /** Un-settled or woken by hand: kept in the list until it answers again. */
  keep: { input: z.object({ key: keySchema }), output: ok },
  snoozes_list: {
    input: z.null(),
    output: z.object({ snoozes: z.array(snoozeSchema) }),
  },
  snooze_set: {
    input: snoozeSchema.omit({ wokeAt: true }),
    output: z.object({ ok: z.boolean() }),
  },
  snooze_clear: {
    input: z.object({ key: z.string().min(1).max(300) }),
    output: z.object({ ok: z.boolean() }),
  },
});
