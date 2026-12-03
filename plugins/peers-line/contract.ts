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

export const rpcContract = defineRpcContract({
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
