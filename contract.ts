// Shared RPC contract between server.ts and app.tsx. app.tsx imports types
// only; the schemas run at the wire boundary on the server.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const linkedServerSchema = z.object({
  /** Folder name under ~/.bb-machines, e.g. "my-mac.getbb.app". */
  id: z.string(),
  /** The remote server machine's name, or its host name until it answers. */
  label: z.string(),
  /** Base URL of the remote server (also its web UI). */
  url: z.string(),
  ok: z.boolean(),
  error: z.string().nullable(),
});
export type LinkedServer = z.infer<typeof linkedServerSchema>;

export const indicatorSchema = z.enum([
  "none",
  "runtime",
  "waiting-for-input",
  "unread-error",
  "unread-success",
  "queued-waiting",
]);
export type Indicator = z.infer<typeof indicatorSchema>;

export const remoteThreadSchema = z.object({
  id: z.string(),
  title: z.string(),
  status: z.string(),
  indicator: indicatorSchema,
  updatedAt: z.number(),
  projectId: z.string().nullable(),
  projectName: z.string().nullable(),
  providerId: z.string().nullable(),
  machineName: z.string().nullable(),
  parentThreadId: z.string().nullable(),
  failure: z.string().nullable(),
});
export type RemoteThread = z.infer<typeof remoteThreadSchema>;

export const timelineRowSchema = z.object({
  id: z.string(),
  kind: z.enum(["user", "assistant", "system", "work", "turn"]),
  text: z.string(),
  title: z.string().nullable(),
  status: z.string().nullable(),
  createdAt: z.number().nullable(),
});
export type TimelineRow = z.infer<typeof timelineRowSchema>;

export const remoteProjectSchema = z.object({
  id: z.string(),
  name: z.string(),
  machines: z.array(z.string()),
});
export type RemoteProject = z.infer<typeof remoteProjectSchema>;

const serverRef = z.object({ serverId: z.string().min(1) });
const threadRef = serverRef.extend({ threadId: z.string().min(1) });

export const rpcContract = defineRpcContract({
  servers_list: {
    input: z.null(),
    output: z.object({ servers: z.array(linkedServerSchema) }),
  },
  threads_list: {
    input: serverRef.extend({ archived: z.boolean().optional() }),
    output: z.object({ threads: z.array(remoteThreadSchema) }),
  },
  thread_view: {
    input: threadRef,
    output: z.object({
      server: linkedServerSchema,
      thread: remoteThreadSchema,
      rows: z.array(timelineRowSchema),
      webUrl: z.string(),
    }),
  },
  thread_send: {
    input: threadRef.extend({ text: z.string().trim().min(1).max(100_000) }),
    output: z.object({ ok: z.boolean() }),
  },
  thread_stop: {
    input: threadRef,
    output: z.object({ ok: z.boolean() }),
  },
  projects_list: {
    input: serverRef,
    output: z.object({ projects: z.array(remoteProjectSchema) }),
  },
  thread_spawn: {
    input: serverRef.extend({
      projectId: z.string().min(1),
      prompt: z.string().trim().min(1).max(100_000),
      title: z.string().trim().max(200).optional(),
    }),
    output: z.object({ threadId: z.string() }),
  },
});
