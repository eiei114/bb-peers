// The RPC contract, for two callers:
// - this computer's app and CLI: `status` and `sync`;
// - Peers Plugin Sync on another computer, through Peers (`peer_plugin_rpc`), which
//   calls the `peer_*` methods here. Those run when this computer receives
//   plugins: they list what it has, take files, and install.
// app code imports types only; the schemas run at the wire boundary.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { ACTIONS, ITEM_STATES, JOB_STATES, MACHINE_STATES, NOTES, PEER_JOB_STATES } from "./lib/plan";

export { SYNC_CHANGED } from "./lib/signal";

/** Bumped when the peer_* methods change in a way an older Peers Plugin Sync there cannot follow. */
export const PROTOCOL = 1;

const pluginIdSchema = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,99}$/u);
const transferIdSchema = z.string().regex(/^[a-z0-9-]{8,64}$/u);
const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/u);
/** A file's place in the plugin's folder, with forward slashes. */
const filePathSchema = z.string().min(1).max(500);

export const pluginStateSchema = z.object({
  id: z.string(),
  name: z.string(),
  version: z.string(),
  enabled: z.boolean(),
  /** bb's status there: running, failed, disabled, … */
  status: z.string(),
  /** path: a folder (sent as its files); managed: Git, npm or a bundled plugin, which bb fetches by its source. */
  kind: z.enum(["path", "managed"]),
  /** The source as installed: path:…, git:…, npm:…, builtin:… */
  source: z.string(),
  subdirectory: z.string().nullable(),
  /** For a folder: the digest of its files here, or of the copy Peers Plugin Sync put on that computer. */
  digest: z.string().nullable(),
});

export const inventorySchema = z.object({
  protocol: z.number(),
  /** Peers Plugin Sync's version there. */
  version: z.string(),
  platform: z.string(),
  /** How it runs npm there, or why it cannot. */
  npm: z.string(),
  npmOk: z.boolean(),
  plugins: z.array(pluginStateSchema),
});

export const planItemSchema = z.object({
  pluginId: z.string(),
  name: z.string(),
  local: pluginStateSchema.nullable(),
  remote: pluginStateSchema.nullable(),
  action: z.enum(ACTIONS),
  note: z.enum(NOTES).nullable(),
});

export const machineSchema = z.object({
  serverId: z.string(),
  label: z.string(),
  state: z.enum(MACHINE_STATES),
  /** Why it is not ready, in English. */
  message: z.string().nullable(),
  /** Peers Plugin Sync's version there. */
  version: z.string().nullable(),
  npm: z.string().nullable(),
  npmOk: z.boolean().nullable(),
  items: z.array(planItemSchema),
});

export const jobItemSchema = z.object({
  serverId: z.string(),
  label: z.string(),
  pluginId: z.string(),
  name: z.string(),
  action: z.enum(ACTIONS),
  state: z.enum(ITEM_STATES),
  /** What happened, in English (the error when it failed). */
  message: z.string().nullable(),
  /** It failed because that computer has it from another kind of source: Replace would install this one. */
  replaceable: z.boolean(),
});

export const jobSchema = z.object({
  id: z.string(),
  trigger: z.enum(["manual", "auto"]),
  state: z.enum(JOB_STATES),
  startedAt: z.number(),
  finishedAt: z.number().nullable(),
  items: z.array(jobItemSchema),
  /** A computer that could not be reached or has no Peers Plugin Sync, in English. */
  errors: z.array(z.object({ serverId: z.string(), label: z.string(), message: z.string() })),
});

const okSchema = z.object({ ok: z.boolean() });
const jobIdSchema = z.object({ jobId: z.string() });

export const rpcContract = defineRpcContract({
  /** What each connected computer has against this one, and the job running now or last. */
  status: {
    input: z.object({ refresh: z.boolean().optional() }).nullable(),
    output: z.object({
      /** Whether Peers is installed here. */
      peers: z.boolean(),
      autoSync: z.boolean(),
      local: z.array(pluginStateSchema),
      machines: z.array(machineSchema),
      job: jobSchema.nullable(),
      /** The command that installs Peers Plugin Sync on a computer that has none. */
      installCommand: z.string(),
    }),
  },
  /**
   * Sync to this computer's plugins: one computer or all, every plugin or
   * some. A plugin that computer has from another kind of source is replaced
   * (removing its settings there) only when listed in `replace`.
   */
  sync: {
    input: z.object({
      serverId: z.string().nullable().optional(),
      pluginIds: z.array(z.string()).nullable().optional(),
      replace: z.array(z.string()).optional(),
    }),
    output: jobIdSchema,
  },

  // ---- Called by Peers Plugin Sync on the computer that syncs, through Peers. ----

  /** The plugins this computer has (not those included with bb). */
  peer_inventory: { input: z.null(), output: inventorySchema },
  /** Start taking a folder plugin's files; answers the ones still needed (the rest are in the copy here). */
  peer_stage_begin: {
    input: z.object({
      transferId: transferIdSchema,
      pluginId: pluginIdSchema,
      digest: sha256Schema,
      files: z.array(z.object({ path: filePathSchema, sha256: sha256Schema, size: z.number().int().nonnegative() })).max(5000),
    }),
    output: z.object({ need: z.array(z.string()) }),
  },
  /** Some of the needed files, base64. */
  peer_stage_put: {
    input: z.object({
      transferId: transferIdSchema,
      files: z.array(z.object({ path: filePathSchema, data: z.string() })).max(500),
    }),
    output: okSchema,
  },
  /** Install the folder whose files arrived (as a job: its dependencies take a while). */
  peer_apply_copy: {
    input: z.object({ transferId: transferIdSchema, enabled: z.boolean(), replace: z.boolean() }),
    output: jobIdSchema,
  },
  /** Install or update a plugin bb fetches itself (Git, npm, bundled), as a job. */
  peer_apply_source: {
    input: z.object({
      pluginId: pluginIdSchema,
      mode: z.enum(["install", "update", "replace"]),
      source: z.string().min(1).max(2000),
      subdirectory: z.string().max(500).nullable(),
      version: z.string().max(100),
      enabled: z.boolean(),
    }),
    output: jobIdSchema,
  },
  peer_set_enabled: { input: z.object({ pluginId: pluginIdSchema, enabled: z.boolean() }), output: okSchema },
  peer_job: {
    input: z.object({ jobId: z.string() }),
    output: z.object({ state: z.enum(PEER_JOB_STATES), message: z.string().nullable(), replaceable: z.boolean() }),
  },
});
