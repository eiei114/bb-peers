// Tells Peers Line's server which threads are open, from a header row that
// draws nothing. bb shows it in every thread pane, settled ones too, and on
// phones while the sidebar is closed, so it knows when a thread is opened and
// left wherever that happens.
//
// Opening a settled or snoozed thread unarchives it so it takes messages
// (the list keeps it where it was); leaving puts it back, or settles a thread
// that finished. See server.ts.
import { useEffect, useMemo, useRef } from "react";
import {
  experimental_useThread as useThread,
  useRpc,
  type ExperimentalThreadHeaderRowProps,
} from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "@/contract";

/** Well inside the server's lease, so a slow tab still counts. */
const RENEW_MS = 45_000;

function newViewer(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }
}

export function ThreadPresence({ threadId }: ExperimentalThreadHeaderRowProps) {
  const rpc = useRpc<typeof rpcContract>();
  const state = useThread(threadId);
  const archived = state.status === "ready" && state.thread.archivedAt !== null;
  // One per pane and thread, so two windows on one thread both count.
  const viewer = useMemo(newViewer, [threadId]);
  // Calls go in order, so leaving never reaches the server before opening.
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  const send = (method: "view_start" | "view_renew" | "view_end") => {
    const call = chain.current.then(() => rpc.call(method, { threadId, viewer }));
    chain.current = call.catch(() => undefined);
    return call;
  };

  useEffect(() => {
    let open = true;
    void send("view_start").catch(() => undefined);
    const timer = window.setInterval(() => {
      send("view_renew").then(
        ({ ok }) => {
          // The server let this viewer go (it slept past the lease): count it again.
          if (!ok && open) void send("view_start").catch(() => undefined);
        },
        () => undefined,
      );
    }, RENEW_MS);
    return () => {
      open = false;
      window.clearInterval(timer);
      void send("view_end").catch(() => undefined);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per thread shown
  }, [rpc, threadId, viewer]);

  // Settled while open, here or elsewhere: keep it taking messages.
  useEffect(() => {
    if (archived) void send("view_start").catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- when it becomes archived
  }, [archived]);

  return null;
}
