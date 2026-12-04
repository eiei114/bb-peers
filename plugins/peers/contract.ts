// Shared RPC contract between server.ts and app.tsx (and the Peers Line
// plugin, which calls these by name). app.tsx imports types only; the
// schemas run at the wire boundary on the server.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export { PEERS_CHANGED } from "./lib/signal";
export type { PeersChange } from "./lib/signal";

export const routeKindSchema = z.enum(["local-network", "private-overlay", "relay", "custom"]);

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
  /** The way it is reached now ("bb connect", "Tailscale"), when known. */
  route: z.string().nullable(),
  /** The ways it can be reached, one per kind, best first: what can be chosen. */
  routes: z.array(z.object({ kind: routeKindSchema, name: z.string() })),
  /** The kind of route chosen for it; null when Peers picks whichever answers. */
  use: routeKindSchema.nullable(),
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
  /** When the thread was archived; null when it is not. */
  archivedAt: z.number().nullable(),
});
export type RemoteThread = z.infer<typeof remoteThreadSchema>;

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

// ---- New thread: every project on every machine, as T3 Code's "New thread in…" --

/** A machine of this bb's: this computer, or a computer joined to it. */
export const newThreadHostSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** This server's own machine. */
  local: z.boolean(),
  connected: z.boolean(),
});
export type NewThreadHost = z.infer<typeof newThreadHostSchema>;

/** A project on one machine, in the New thread picker. */
export const newThreadRowSchema = z.object({
  key: z.string(),
  name: z.string(),
  hostId: z.string(),
  /** Its folder on that machine. */
  path: z.string().nullable(),
  /** The project here; null when only that computer's own bb has it (choosing it adds it here). */
  projectId: z.string().nullable(),
  /** The project here has that folder already; false: choosing it adds the folder first. */
  ready: z.boolean(),
});
export type NewThreadRow = z.infer<typeof newThreadRowSchema>;

export const newThreadTargetsSchema = z.object({
  hosts: z.array(newThreadHostSchema),
  rows: z.array(newThreadRowSchema),
  /** Connected computers whose own bb did not answer, so their projects not set up here are missing. */
  unreachable: z.array(z.object({ label: z.string(), error: z.string() })),
});
export type NewThreadTargets = z.infer<typeof newThreadTargetsSchema>;

// ---- For other plugins ----------------------------------------------------------

/** A connected computer as another plugin sees it. */
export const pluginServerSchema = z.object({
  /** Peers' id for it (its folder under ~/.bb-machines): what peer_plugin_rpc takes. */
  serverId: z.string(),
  /** Its machine's name. */
  label: z.string(),
  /** Its own machine there (the one without a route): its projects with folders on it are that computer's. */
  mainHostId: z.string().nullable(),
  /** This bb's machine for the same computer, when that computer also joined this bb (matched by name). */
  localHostId: z.string().nullable(),
  /** Why it could not be asked just now; null when it answered. */
  error: z.string().nullable(),
});
export type PluginServer = z.infer<typeof pluginServerSchema>;

// ---- Connecting two computers ------------------------------------------------

/** An invite this server made for another computer to join it. */
export const inviteSchema = z.object({
  /** What the other computer pastes. Carries a one-time enrollment secret. */
  code: z.string(),
  /** The pending machine the invite created here. */
  hostId: z.string(),
  expiresAt: z.number(),
  serverUrl: z.string(),
});
export type Invite = z.infer<typeof inviteSchema>;

/** Progress of joining another server (and, optionally, it joining back). */
export const joinJobSchema = z.object({
  id: z.string(),
  serverLabel: z.string(),
  serverUrl: z.string(),
  state: z.enum(["running", "done", "failed"]),
  /** "skipped" when this computer had already joined that server. */
  install: z.enum(["running", "done", "skipped", "failed"]),
  /** The other server joining this one, when the invite asked for it. */
  back: z.enum(["off", "waiting", "running", "done", "already", "failed"]),
  /** Connecting to the other server's other computers too, when the invite asked for it. */
  mesh: z.enum(["off", "waiting", "running", "done", "failed"]),
  /** Each of those computers, both ways. */
  others: z.array(
    z.object({
      label: z.string(),
      state: z.enum(["waiting", "running", "done", "failed"]),
      error: z.string().nullable(),
    }),
  ),
  error: z.string().nullable(),
  /** The installer's last lines, for when something goes wrong. */
  log: z.array(z.string()),
});
export type JoinJob = z.infer<typeof joinJobSchema>;

export const inviteStatusSchema = z.object({
  state: z.enum(["waiting", "joined", "expired", "gone"]),
  /** The joined computer's name. */
  machineName: z.string().nullable(),
  /** This server joining that computer back. */
  back: joinJobSchema.nullable(),
});
export type InviteStatus = z.infer<typeof inviteStatusSchema>;

export const joinCheckSchema = z.object({
  serverLabel: z.string(),
  serverUrl: z.string(),
  expiresAt: z.number(),
  connectBack: z.boolean(),
  /** Joining also connects this computer to the inviting computer's other computers. */
  mesh: z.boolean(),
  /** Why joining cannot go ahead, or "joined" when only the way back is left. */
  problem: z.enum(["expired", "self", "joined"]).nullable(),
});
export type JoinCheck = z.infer<typeof joinCheckSchema>;

/** Progress of disconnecting this computer from a peer: bb's installer removing the machine service here. */
export const disconnectJobSchema = z.object({
  id: z.string(),
  serverId: z.string(),
  serverLabel: z.string(),
  state: z.enum(["running", "done", "failed"]),
  error: z.string().nullable(),
  /** The installer's last lines, for when something goes wrong. */
  log: z.array(z.string()),
});
export type DisconnectJob = z.infer<typeof disconnectJobSchema>;

const codeInput = z.object({ code: z.string().min(1).max(8_000) });

export const rpcContract = defineRpcContract({
  invite_create: {
    /** mesh: the computer that joins also connects to this computer's other computers (needs connectBack). */
    input: z.object({ connectBack: z.boolean(), mesh: z.boolean().optional() }),
    output: inviteSchema,
  },
  invite_status: {
    input: z.object({ hostId: z.string().min(1) }),
    output: inviteStatusSchema,
  },
  invite_cancel: {
    input: z.object({ hostId: z.string().min(1) }),
    output: z.object({ ok: z.boolean() }),
  },
  join_check: { input: codeInput, output: joinCheckSchema },
  join_start: { input: codeInput, output: joinJobSchema },
  join_status: {
    input: z.object({ jobId: z.string().min(1) }),
    output: z.object({ job: joinJobSchema.nullable() }),
  },
  /** Called by a computer that just joined this server, to have this server join it back. */
  peer_join: {
    input: codeInput.extend({ token: z.string().min(1).max(200) }),
    output: z.object({ jobId: z.string().nullable(), already: z.boolean() }),
  },
  /**
   * Called by a computer that just joined this server with an invite that
   * asked for it: an invite code from each of this server's other peers, so
   * it can join them too.
   */
  peer_introduce: {
    input: z.object({ token: z.string().min(1).max(200), serverId: z.string().max(200).nullable() }),
    output: z.object({
      invites: z.array(z.object({ label: z.string(), code: z.string().nullable(), error: z.string().nullable() })),
    }),
  },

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
  /**
   * Stop and remove the machine service this computer runs for a peer, so
   * this computer no longer connects to it. Follow it with disconnect_status.
   */
  server_disconnect: {
    input: serverRef,
    output: disconnectJobSchema,
  },
  disconnect_status: {
    input: z.object({ jobId: z.string().min(1) }),
    output: z.object({ job: disconnectJobSchema.nullable() }),
  },
  /** Reach a peer only one way (a route kind it has), or null to use whichever answers. */
  route_use: {
    input: serverRef.extend({ use: routeKindSchema.nullable() }),
    output: z.object({ ok: z.boolean() }),
  },
  threads_list: {
    input: serverRef.extend({ archived: z.boolean().optional() }),
    output: z.object({ threads: z.array(remoteThreadSchema) }),
  },
  /** Archive (with its child threads) or unarchive a thread on a peer. */
  thread_archive: {
    input: threadRef.extend({ archived: z.boolean() }),
    output: z.object({ ok: z.boolean() }),
  },

  /** Every project on every machine, for the New thread picker. */
  new_thread_targets: { input: z.null(), output: newThreadTargetsSchema },
  /**
   * Add a project's folder on a machine here, once, before a new thread there:
   * as a folder of the project here (projectId), or as a new project.
   */
  new_thread_prepare: {
    input: z.object({
      projectId: z.string().min(1).nullable(),
      name: z.string().min(1).max(200),
      hostId: z.string().min(1),
      path: z.string().min(1).max(4_000),
    }),
    output: z.object({ projectId: z.string() }),
  },
  /** An agent and model a machine can run for a project: its default there, else the machine's first agent. */
  new_thread_execution: {
    input: z.object({ projectId: z.string().min(1), hostId: z.string().min(1) }),
    output: z.object({ providerId: z.string().nullable(), model: z.string().nullable() }),
  },

  // ---- For other plugins: their own counterpart on a connected computer's bb ----
  /** The connected computers, for a plugin that reaches its counterpart on them (peer_plugin_rpc). */
  peer_plugin_servers: { input: z.null(), output: z.object({ servers: z.array(pluginServerSchema) }) },
  /**
   * Call one of the calling plugin's own rpc methods on a connected computer's
   * bb (the plugin with the same id there), with this computer's machine
   * credential, which stays in Peers. Only plugins may call it. A failure there
   * comes back as `error`, with bb's error code when it sent one
   * ("plugin_not_found" when that bb does not have the plugin).
   */
  peer_plugin_rpc: {
    input: z.object({
      serverId: z.string().min(1),
      method: z.string().regex(/^[A-Za-z0-9_.-]{1,200}$/u),
      input: z.unknown(),
    }),
    output: z.object({
      ok: z.boolean(),
      result: z.unknown(),
      error: z.object({ code: z.string().nullable(), status: z.number().nullable(), message: z.string() }).nullable(),
    }),
  },
});
