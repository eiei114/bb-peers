# Peers Line

Part of the [Peers family](https://github.com/eiei114/bb-peers) of [bb](https://github.com/get-bb/bb) plugins.

A sidebar thread list with three lines per thread that puts every
machine's threads in one list, newest first:

- this computer's threads, and
- with the [Peers](https://github.com/eiei114/bb-peers/tree/main/plugins/peers) plugin, the
  threads of the other bb servers this computer is connected to.

Each row shows the project, the title, the machine and the agent, plus
"needs input", "working" or how long ago it last answered.

The list has five parts, top to bottom:

- **Pinned**: threads pinned here (bb's Pin, in a row's right-click menu)
  stay at the very top, in bb's pin order, until you unpin them, whatever
  they are doing. A pinned thread cannot be settled or snoozed: hover it →
  **Unpin**. One settled elsewhere (bb's own Archive, the other computer)
  comes back.
- **The threads that want you**: finished, needing input or failed, ordered
  by when they last answered or needed you (reading one does not move it).
- **Working**: threads whose agent is running. When the run ends the thread
  goes back to the top.
- **Snoozed** (folded): hover a row → the clock → in 1 hour, in 3 hours,
  this evening, tomorrow, next week, indefinitely, or a time of your own
  (Custom…). The thread comes back to the top at that time, marked **Woke**
  until you open it or click the mark. **Wake** brings it back now.
- **Settled** (folded): hover a row → **Settle**. Settling is bb's archive,
  done on the computer the thread lives on, so every computer sees it
  settled. Hover a settled row → **Un-settle** to bring it back.

A thread settles when you settle it. To have threads settle on their own,
turn on Settings → Plugins → Peers Line → Settle finished threads: a thread
then settles when you leave it after reading what it finished, when it is
not working, has nothing running in the background (agents, commands or
workflows it started), needs nothing from you, and its latest answer was
read. It is off by default, since an answer you have read can still be
waiting for your reply or go-ahead. One you un-settled or that woke from a
snooze stays until it answers again, and a pinned one stays until you unpin
it.

A settled thread that starts working again on its own (a background task it
started finished and woke its agent) or answers comes back out of Settled, so
its new answer lands at the top. A snoozed one keeps its time.

A settled or snoozed thread opens with its composer, ready for a message.
While it is open, Peers Line unarchives it (bb takes no messages in an
archived thread) and keeps it listed where it was. Send a message and it
goes back to the top of the list; leave it untouched and it is settled (or
snoozed) again.

In place of the time, a row shows what its thread is doing: **Input**,
**Working**, **Waiting**, **Failed**, **Done** (finished and not yet read) or
**Woke**.

Threads that need input or are working cannot be settled or snoozed.

Click a peer's thread to open it here as an ordinary thread (Peers creates it
on first open; the agent keeps running on the other computer). A thread that
is already open here is listed once.

## Setup

```sh
bb plugin install peers-line@bb-community   # or, in a checkout: bb plugin install ./plugins/peers-line
```

bb uses it as the sidebar's thread list when no other list plugin is
installed. To pick it or switch back: Settings → Appearance → Thread list, or

```sh
bb settings ui set sidebar.threadListProvider peers-line/peers-line
bb settings ui set sidebar.threadListProvider thread-list/thread-list
```

Peers is optional. Without it, the list shows this computer's threads in the
same layout. With it, the other machines' threads are read every few seconds
and when the window regains focus.

## Language

The list is in English, Japanese, Simplified Chinese, Traditional Chinese,
Korean, Spanish, French or German. By default it follows your system's
language and uses English when that is none of these. To pick one: Settings →
Plugins → Peers Line → Language.

## Development

This plugin lives in the [bb-peers](https://github.com/eiei114/bb-peers) repository with the rest of the
Peers family; `shared/` there holds the code both plugins use.

```sh
cd plugins/peers-line
npm ci
npm run typecheck
bb plugin build
bb plugin install .
```

MIT License.
