# bb-plugin-peers-line

Part of the Peers family of [bb](https://github.com/get-bb/bb) plugins.

A sidebar thread list with three lines per thread that puts every
machine's threads in one list, newest first:

- this computer's threads, and
- with the [Peers](https://github.com/eiei114/bb-plugin-peers) plugin, the
  threads of the other bb servers this computer is connected to.

Each row shows the project, the title, the machine and the agent, plus
"needs input", "working" or how long ago it last answered. Working threads
come first; the rest are ordered by when they last answered or needed you, so
reading a thread does not move it.

Click a peer's thread to open it here as an ordinary thread (Peers creates it
on first open; the agent keeps running on the other computer). A thread that
is already open here is listed once.

## Setup

```sh
bb plugin install peers-line@bb-community   # or: bb plugin install .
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

## Development

```sh
npm install
npm run typecheck
bb plugin build
bb plugin install .
```

MIT License.
