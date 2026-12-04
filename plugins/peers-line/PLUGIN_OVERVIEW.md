A sidebar thread list with three lines per thread (project and status, title,
machine and agent) and every machine's threads in one list, newest first.

## What you get

- This computer's threads and, with the Peers plugin, the threads of the other
  bb servers it is connected to, in one list.
- Each row shows the project, the title, the machine and the agent, and
  whether the thread needs input, is working, or how long ago it answered.
- Pinned threads at the very top until unpinned; they are never settled.
- The threads that want you next, newest first; working threads below,
  coming back up when they finish.
- Hover a row to settle it (bb's archive, on the computer it lives on) or
  snooze it until later; settled and snoozed threads fold away at the bottom.
- Threads settle when you settle them. A setting (off by default) settles a
  thread you leave after reading what it finished, unless something it
  started still runs in the background.
- A settled thread that starts working again on its own, or answers, comes
  back out of Settled.
- A settled thread opens ready for a message; sending one brings it back to
  the top, leaving it untouched keeps it settled.
- Click a peer's thread to open it here as an ordinary thread.

## How it works

The list reads this computer's threads from bb's own sidebar data. When the
Peers plugin is installed, it asks Peers for the other servers' threads every
few seconds and when the window regains focus. No credentials pass through
this plugin. A snooze archives the thread and this plugin's backend
unarchives it at the chosen time, so the computer that snoozed it has to be
on then. A header row that draws nothing tells the backend which threads are
open: an open settled thread is unarchived until you leave it, and a finished
one you leave is archived.

## Limits

- Peers is needed for other machines' threads; without it the list shows this
  computer only.
- A peer's changes show up within a few seconds, not instantly.
