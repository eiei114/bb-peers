# bb-plugin-peers

Work in the threads of your other [bb](https://github.com/get-bb/bb) servers —
for example the bb on your Mac and the one on your Windows PC — from either
one, as ordinary threads, while the agent keeps running on the other
computer.

- **Peers agent**: pick **Peers** as the agent in the normal new-thread
  composer and a model such as *MacBook Pro · Claude Code · Sonnet*. The
  thread is an ordinary thread here — sidebar, timeline, approvals, questions,
  stop — but the agent, its files and its workspace are on the other computer.
- **Open a peer's thread here**: the **Peers** panel lists every peer
  server's threads with bb's status dots. Click one and it opens as an
  ordinary thread here (created on first open), with its history, and you
  keep talking to it. Anything typed on the other computer shows up here too.
- **All machines thread list**: the sidebar lists this computer's threads and
  every peer's in one list, newest first. Each row shows the project, the
  title, the machine and the agent; click a peer's thread to open it here.
  bb picks it as the sidebar's thread list when no other list plugin is
  installed; switch back under Settings → Appearance, or with
  `bb settings ui set sidebar.threadListProvider thread-list/thread-list`.
- Every Peers thread shows which computer it runs on, on its row in the
  thread list and above its composer.
- Videos you attach also go as still frames (taken with this computer's
  `ffmpeg`, when it has one), so the agent on the other computer can see them.
- The Peers view (eye icon on a row) reads a peer thread without opening it
  here; **+** next to a server starts a new thread there with the project,
  machine, checkout or worktree, agent, model, reasoning and permissions you
  pick.
- `bb peers` for agents and terminals (see below).

## Setup

A server is a *peer* when this machine has joined it as an execution machine.

1. On the other bb: `bb machine create --provider manual` (or Settings →
   Machines → Add a machine). Run the printed command on this computer.
2. Install the plugin here: `bb plugin install peers@bb-community`
   (or from a checkout: `bb plugin install .`).
3. To see this server's threads from the other one too, repeat both steps in
   the other direction.

bb connect (both servers signed in to the same getbb.app account) is the
easiest route between the two; a Tailscale or LAN route works too.

## CLI

```sh
bb peers servers
bb peers threads <server> [--archived]
bb peers projects <server>
bb peers show <server> <thread-id>
bb peers output <server> <thread-id>
bb peers tell <server> <thread-id> [--model <id>] [--file <path>]... <message...>
bb peers spawn <server> --project <project-id> [--title <t>] [--machine <host-id>] [--worktree]
               [--provider <id>] [--model <id>] [--reasoning <level>] [--permission <mode>]
               [--file <path>]... <prompt...>
bb peers wait <server> <thread-id> [--timeout <seconds>]
bb peers requests <server> <thread-id>
bb peers approve <server> <thread-id> <request-id> [--session]
bb peers deny <server> <thread-id> <request-id>
bb peers answer <server> <thread-id> <request-id> <answer> [<answer>...]
bb peers stop <server> <thread-id>
```

`<server>` is the id from `bb peers servers`, the server machine's name, or a
unique part of either. Every command takes `--json`. The bundled
`peers` skill teaches agents to delegate with `spawn`, `wait` and
`output`, and to leave approvals to the user unless told otherwise.

## How it works

bb's machine installer stores the joined server's address and this machine's
credential in `~/.bb-machines/<server-host>/` (`config.json`, `auth.json`).
The plugin reads them there and calls the other server's HTTP API. Credentials
stay in this machine's bb processes; RPC results and thread data never
include them. The `Joined servers folder` setting (or `BB_PEERS_DIR`) points
at a different folder.

The Peers agent is a bb provider whose bridge runs in this machine's host
daemon. Starting a Peers thread starts one on the peer, in the project with
the same git remote (or name); each message is sent there, and the bridge
follows that thread's events and replays them here as the thread's own turns,
items and requests. Approvals and questions the peer's agent raises appear
here and your answer goes back. Opening a peer thread here binds a new local
thread to it and replays its history first. The peer's agent works in the
peer's workspace; the local thread's environment is only a placeholder bb
requires.

## Limits

- The other computer must be on and reachable (bb connect or a private
  route).
- A Peers thread follows its peer thread while bb keeps its session open.
  After bb releases an idle session, activity on the other computer shows up
  when the thread is next used here.
- The local project must match one on the peer (same git remote or name).
- Peer threads appear in bb's own thread list once opened here; the Peers
  panel lists all of them.
- The plugin uses the credential bb gives an enrolled machine, which today may
  read and drive threads. If bb narrows machine credentials
  ([get-bb/bb#6374](https://github.com/get-bb/bb/issues/6374)) parts of the
  plugin may need an update. Native support is requested in
  [get-bb/bb#8598](https://github.com/get-bb/bb/issues/8598).

## Development

```sh
npm install
npm run typecheck
bb plugin build
bb plugin install .
```

MIT License.
