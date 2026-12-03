// The realtime signal the Peers server side publishes when a peer server's
// threads change. Kept apart from contract.ts so the app bundle does not pull
// in zod or the server SDK for one constant.
export const PEERS_CHANGED = "peers-changed";

/** Payload of the PEERS_CHANGED realtime signal. */
export interface PeersChange {
  serverId: string;
  /** The thread that changed, or null when the list or connection changed. */
  threadId: string | null;
}
