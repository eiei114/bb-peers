// Kept apart from contract.ts so the app bundle does not pull in zod or the
// server SDK for one constant.
/** Realtime signal: the snoozes changed (one woke up, or one was set). */
export const SNOOZES_CHANGED = "snoozes-changed";
