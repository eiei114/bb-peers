// Kept apart from contract.ts so the app bundle does not pull in zod or the
// server SDK for one constant.
/** Realtime signal: a sync started, moved on, or finished. */
export const SYNC_CHANGED = "sync-changed";
