// Other plugins reach their own counterpart on a connected computer's bb
// through Peers: TAKT Podium here shows and drives TAKT on the other computer
// by calling TAKT Podium there. A plugin may call only the plugin with its own
// id on the other bb, and this computer's machine credential stays in Peers.
import type { BbPluginApi, ExperimentalPluginRpcHandlerContext } from "@get-bb/plugin-sdk";
import type { PluginServer } from "./contract";
import { asArray, hostOf, remoteRequest, RemoteError, type DirectoryCache, type PeerCredential } from "./remote";
import { sameName, withTimeout } from "./new-thread";

/** How long the list waits for one computer's own bb before reporting it unreachable. */
const SERVER_TIMEOUT_MS = 6_000;

export interface PluginBridgeDeps {
  peers: () => Promise<PeerCredential[]>;
  findPeer: (ref: string) => Promise<PeerCredential>;
  directory: DirectoryCache;
}

type Json = Record<string, unknown>;

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function createPluginBridge(bb: BbPluginApi, deps: PluginBridgeDeps) {
  async function servers(): Promise<PluginServer[]> {
    const [peers, hosts] = await Promise.all([deps.peers(), bb.sdk.hosts.list().catch(() => [])]);
    // This bb's machines that are other computers, to match a connected computer by name.
    const remoteHosts = asArray(hosts, "hosts").filter(
      (host) => typeof host.id === "string" && typeof host.name === "string" && host.route !== null && host.route !== undefined,
    );
    return Promise.all(
      peers.map(async (peer): Promise<PluginServer> => {
        const fallback = deps.directory.peek(peer.id)?.label ?? hostOf(peer.url);
        try {
          const dir = await withTimeout(deps.directory.get(peer), SERVER_TIMEOUT_MS, `${fallback} did not answer`);
          const label = dir.label ?? fallback;
          const local = remoteHosts.find((host) => sameName(host.name as string, label));
          return { serverId: peer.id, label, mainHostId: dir.mainHostId, localHostId: (local?.id as string | undefined) ?? null, error: null };
        } catch (cause) {
          return { serverId: peer.id, label: fallback, mainHostId: null, localHostId: null, error: errorText(cause) };
        }
      }),
    );
  }

  async function call(pluginId: string, serverId: string, method: string, input: unknown) {
    let peer: PeerCredential;
    try {
      peer = await deps.findPeer(serverId);
    } catch (cause) {
      return { ok: false, result: null, error: { code: "peer_not_found", status: null, message: errorText(cause) } };
    }
    const path = `/api/v1/plugins/${encodeURIComponent(pluginId)}/rpc/${encodeURIComponent(method)}`;
    try {
      const body = await remoteRequest(peer, "POST", path, input ?? null);
      // A plugin rpc answers { ok: true, result } or { ok: false, error: { code, message } }.
      if (isObject(body) && body.ok === false) {
        const error = isObject(body.error) ? body.error : {};
        return {
          ok: false,
          result: null,
          error: {
            code: typeof error.code === "string" ? error.code : null,
            status: null,
            message: typeof error.message === "string" ? error.message : `${hostOf(peer.url)} refused ${method}`,
          },
        };
      }
      return { ok: true, result: isObject(body) && "result" in body ? (body.result ?? null) : (body ?? null), error: null };
    } catch (cause) {
      return {
        ok: false,
        result: null,
        error: {
          code: cause instanceof RemoteError ? cause.code : null,
          status: cause instanceof RemoteError ? cause.status : null,
          message: errorText(cause),
        },
      };
    }
  }

  return {
    handlers: {
      peer_plugin_servers: async () => ({ servers: await servers() }),
      peer_plugin_rpc: async (
        { serverId, method, input }: { serverId: string; method: string; input?: unknown },
        context: ExperimentalPluginRpcHandlerContext,
      ) => {
        const caller = context.experimental_caller;
        if (caller.kind !== "plugin") throw new Error("Only a plugin can call its counterpart on another computer through Peers");
        return call(caller.pluginId, serverId, method, input);
      },
    },
  };
}
