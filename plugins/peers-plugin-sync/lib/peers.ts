// Other computers, through the Peers plugin: the connected ones, and calls to
// Peers Plugin Sync on them (`peer_plugin_rpc`, which keeps this computer's
// credential in Peers and reaches only the plugin with this plugin's id there).
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const PEERS_PLUGIN_ID = "peers";

export interface PeerServer {
  serverId: string;
  /** Its machine's name. */
  label: string;
  /** Set when that computer's bb did not answer. */
  error: string | null;
}

export class PeerCallError extends Error {
  /** bb's error code there ("plugin_not_found", "unknown_method", …), when it sent one. */
  readonly code: string | null;

  constructor(message: string, code: string | null) {
    super(message);
    this.name = "PeerCallError";
    this.code = code;
  }
}

const serversSchema = z.object({
  servers: z.array(z.object({ serverId: z.string(), label: z.string(), error: z.string().nullable() })),
});
const rpcSchema = z.object({
  ok: z.boolean(),
  result: z.unknown(),
  error: z.object({ code: z.string().nullable(), status: z.number().nullable(), message: z.string() }).nullable(),
});

export function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export function createPeers(bb: BbPluginApi) {
  /** The connected computers; null when Peers is not installed here (or too old to have the list). */
  async function servers(): Promise<PeerServer[] | null> {
    try {
      const result = await bb.sdk.plugins.callRpc({
        pluginId: PEERS_PLUGIN_ID,
        method: "peer_plugin_servers",
        input: null,
        outputSchema: serversSchema,
      });
      return result.servers.map(({ serverId, label, error }) => ({ serverId, label, error }));
    } catch (cause) {
      bb.log.debug(`Peers Plugin Sync found no Peers to reach other computers: ${cause instanceof Error ? cause.message : String(cause)}`);
      return null;
    }
  }

  /** Call Peers Plugin Sync's `method` on a connected computer. */
  async function call<T>(serverId: string, method: string, input: unknown, schema: z.ZodType<T>): Promise<T> {
    const answer = await bb.sdk.plugins.callRpc({
      pluginId: PEERS_PLUGIN_ID,
      method: "peer_plugin_rpc",
      input: { serverId, method, input: (input ?? null) as never },
      outputSchema: rpcSchema,
    });
    if (!answer.ok) {
      throw new PeerCallError(answer.error?.message ?? `${method} failed on the other computer`, answer.error?.code ?? null);
    }
    return schema.parse(answer.result);
  }

  return { servers, call };
}

export type Peers = ReturnType<typeof createPeers>;
