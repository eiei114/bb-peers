// Kept apart from contract.ts so the app bundle does not pull in zod or the
// server SDK for one constant.
/** Realtime signal: the snoozes or open holds changed (one woke up, one was set, one closed). */
export const SNOOZES_CHANGED = "snoozes-changed";
