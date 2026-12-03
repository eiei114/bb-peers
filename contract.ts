// Shared RPC contract between server.ts and app.tsx. app.tsx imports types
// only; the schemas run at the wire boundary on the server.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export { PEERS_CHANGED } from "./lib/signal";
export type { PeersChange } from "./lib/signal";

export const peerServerSchema = z.object({
  /** Folder name under ~/.bb-machines, e.g. "my-mac.getbb.app". */
  id: z.string(),
  /** The remote server machine's name, or its host name until it answers. */
  label: z.string(),
  /** Base URL of the remote server (also its web UI). */
  url: z.string(),
  ok: z.boolean(),
  error: z.string().nullable(),
  /** "live" while a change stream is open, "polling" otherwise. */
  updates: z.enum(["live", "polling"]),
});
export type PeerServer = z.infer<typeof peerServerSchema>;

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
  /** When the thread last finished work or needed the user (reading it does not count); bb's own list sorts on it. */
  activityAt: z.number(),
  projectId: z.string().nullable(),
  projectName: z.string().nullable(),
  providerId: z.string().nullable(),
  hostId: z.string().nullable(),
  machineName: z.string().nullable(),
  parentThreadId: z.string().nullable(),
  failure: z.string().nullable(),
  hasPendingInteraction: z.boolean(),
});
export type RemoteThread = z.infer<typeof remoteThreadSchema>;

export const timelineRowSchema = z.object({
  id: z.string(),
  kind: z.enum(["user", "assistant", "system", "work", "turn"]),
  /** Message text, or a work row's body (output, args, question prompts). */
  text: z.string(),
  title: z.string().nullable(),
  status: z.string().nullable(),
  createdAt: z.number().nullable(),
  workKind: z.string().nullable(),
  command: z.string().nullable(),
  exitCode: z.number().nullable(),
  diff: z
    .object({ path: z.string(), patch: z.string(), added: z.number(), removed: z.number() })
    .nullable(),
  turn: z
    .object({
      turnId: z.string(),
      sourceSeqStart: z.number(),
      sourceSeqEnd: z.number(),
      summaryCount: z.number(),
    })
    .nullable(),
  attachments: z.array(z.string()),
});
export type TimelineRow = z.infer<typeof timelineRowSchema>;

const questionSchema = z.object({
  id: z.string(),
  prompt: z.string(),
  multiSelect: z.boolean(),
  allowFreeText: z.boolean(),
  required: z.boolean(),
  options: z.array(z.object({ value: z.string(), label: z.string(), description: z.string().nullable() })),
});

export const interactionSchema = z.object({
  id: z.string(),
  kind: z.enum(["approval", "user_question", "other"]),
  /** One line saying what is asked, e.g. "Run command" or the plugin title. */
  title: z.string(),
  /** The command, file path, tool, or plan the approval is about. */
  detail: z.string(),
  reason: z.string().nullable(),
  decisions: z.array(z.enum(["allow_once", "allow_for_session", "deny"])),
  questions: z.array(questionSchema),
  /** For approvals of permission grants: the permissions to send back. */
  grantedPermissions: z.unknown().nullable(),
});
export type Interaction = z.infer<typeof interactionSchema>;

export const resolutionSchema = z.union([
  z.object({
    decision: z.enum(["allow_once", "allow_for_session"]),
    grantedPermissions: z.unknown().nullable(),
  }),
  z.object({ decision: z.literal("deny") }),
  z.object({
    kind: z.literal("user_answer"),
    answers: z.record(
      z.string(),
      z.object({ selected: z.array(z.string()).max(4), freeText: z.string().max(4096).optional() }),
    ),
  }),
]);
export type Resolution = z.infer<typeof resolutionSchema>;

export const olderCursorSchema = z.object({ anchorSeq: z.number(), anchorId: z.string() });
export type OlderCursor = z.infer<typeof olderCursorSchema>;

export const remoteProjectSchema = z.object({
  id: z.string(),
  name: z.string(),
  sources: z.array(
    z.object({ hostId: z.string(), machineName: z.string(), path: z.string().nullable(), isDefault: z.boolean() }),
  ),
});
export type RemoteProject = z.infer<typeof remoteProjectSchema>;

export const executionOptionsSchema = z.object({
  providers: z.array(
    z.object({
      id: z.string(),
      displayName: z.string(),
      available: z.boolean(),
      permissionModes: z.array(z.string()),
      reasoningLevels: z.array(z.object({ id: z.string(), label: z.string() })),
    }),
  ),
  models: z.array(
    z.object({
      id: z.string(),
      displayName: z.string(),
      isDefault: z.boolean(),
      reasoningEfforts: z.array(z.string()),
      defaultReasoningEffort: z.string().nullable(),
    }),
  ),
  permissionCeiling: z.string().nullable(),
  modelLoadError: z.string().nullable(),
});
export type ExecutionOptions = z.infer<typeof executionOptionsSchema>;

export const attachmentSchema = z.object({
  name: z.string().min(1).max(255),
  mimeType: z.string().max(200),
  /** File bytes, base64. 25 MiB of file at most. */
  dataBase64: z.string().max(35_000_000),
});
export type AttachmentUpload = z.infer<typeof attachmentSchema>;

const executionChoice = {
  providerId: z.string().optional(),
  model: z.string().optional(),
  reasoningLevel: z.string().optional(),
  permissionMode: z.string().optional(),
};

const serverRef = z.object({ serverId: z.string().min(1) });
const threadRef = serverRef.extend({ threadId: z.string().min(1) });

/** Where a local Peers-provider thread runs. */
export const threadTargetSchema = z.object({
  serverId: z.string(),
  serverLabel: z.string(),
  providerId: z.string().nullable(),
  providerName: z.string().nullable(),
  model: z.string().nullable(),
  /** The peer thread this one follows; null until the peer has created it. */
  remoteThreadId: z.string().nullable(),
});
export type ThreadTarget = z.infer<typeof threadTargetSchema>;

export const rpcContract = defineRpcContract({
  thread_mirror: {
    input: threadRef,
    output: z.object({ threadId: z.string(), created: z.boolean() }),
  },
  thread_targets: {
    input: z.object({ threadIds: z.array(z.string()).max(500) }),
    output: z.object({ targets: z.record(z.string(), threadTargetSchema.nullable()) }),
  },
  servers_list: {
    input: z.null(),
    output: z.object({ servers: z.array(peerServerSchema) }),
  },
  threads_list: {
    input: serverRef.extend({ archived: z.boolean().optional() }),
    output: z.object({ threads: z.array(remoteThreadSchema) }),
  },
  thread_view: {
    input: threadRef,
    output: z.object({
      server: peerServerSchema,
      thread: remoteThreadSchema,
      rows: z.array(timelineRowSchema),
      olderCursor: olderCursorSchema.nullable(),
      interactions: z.array(interactionSchema),
      webUrl: z.string(),
    }),
  },
  thread_older: {
    input: threadRef.extend({ cursor: olderCursorSchema }),
    output: z.object({ rows: z.array(timelineRowSchema), olderCursor: olderCursorSchema.nullable() }),
  },
  turn_details: {
    input: threadRef.extend({
      turnId: z.string(),
      sourceSeqStart: z.number(),
      sourceSeqEnd: z.number(),
    }),
    output: z.object({ rows: z.array(timelineRowSchema) }),
  },
  thread_send: {
    input: threadRef.extend({
      text: z.string().max(100_000),
      attachments: z.array(attachmentSchema).max(10).optional(),
      ...executionChoice,
    }),
    output: z.object({ delivery: z.string() }),
  },
  thread_stop: {
    input: threadRef,
    output: z.object({ ok: z.boolean() }),
  },
  thread_mark_read: {
    input: threadRef,
    output: z.object({ ok: z.boolean() }),
  },
  interaction_resolve: {
    input: threadRef.extend({ interactionId: z.string().min(1), resolution: resolutionSchema }),
    output: z.object({ ok: z.boolean() }),
  },
  projects_list: {
    input: serverRef,
    output: z.object({ projects: z.array(remoteProjectSchema) }),
  },
  execution_options: {
    input: serverRef.extend({
      projectId: z.string().optional(),
      hostId: z.string().optional(),
      providerId: z.string().optional(),
    }),
    output: executionOptionsSchema,
  },
  thread_spawn: {
    input: serverRef.extend({
      projectId: z.string().min(1),
      prompt: z.string().max(100_000),
      title: z.string().trim().max(200).optional(),
      hostId: z.string().optional(),
      workspace: z.enum(["project-default", "checkout", "worktree"]).optional(),
      attachments: z.array(attachmentSchema).max(10).optional(),
      ...executionChoice,
    }),
    output: z.object({ threadId: z.string() }),
  },
});
