# Peers

Part of the [Peers family](https://github.com/eiei114/bb-peers) of bb plugins.

Connect the [bb](https://github.com/get-bb/bb) on your computers — for
example the bb on your Mac and the one on your Windows PC — and work in each
other's threads as ordinary threads, while the agent keeps running on the
computer it belongs to.

- **Connect with a code**: on one computer, Peers → **Invite a computer** →
  **Create invite code** → Copy. On the other, Peers → **Join with a code**,
  paste, **Connect**. With **Connect both ways** on (the default), each
  computer then sees the other's threads.
- **Peers agent**: pick **Peers** as the agent in the normal new-thread
  composer and a model such as *MacBook Pro · Claude Code · Sonnet*. The
  thread is an ordinary thread here — sidebar, timeline, approvals, questions,
  stop — but the agent, its files and its workspace are on the other computer.
- **Open a peer's thread here**: the Peers sidebar lists every connected
  computer's threads with bb's status dots. Click one and it opens as an
  ordinary thread here (created on first open), with its history, and you
  keep talking to it. Anything typed on the other computer shows up here too.
- Every Peers thread shows which computer it runs on, on its row in the
  thread list and above its composer.
- Videos you attach also go as still frames (taken with this computer's
  `ffmpeg`, when it has one), so the agent on the other computer can see them.

For one sidebar list with every computer's threads, newest first, add
[Peers Line](https://github.com/eiei114/bb-peers/tree/main/plugins/peers-line).

## Setup

Install the plugin on both computers: `bb plugin install peers@bb-community`
(or from a checkout of bb-peers: `bb plugin install ./plugins/peers`). Then connect them from the Peers
page as above. Each bb needs an address the other can reach: bb connect (both
signed in to the same getbb.app account) is the easiest; a Tailscale route
works too (Settings → Machines).

Joining runs bb's own machine installer for the other server, the same one
Settings → Machines → **Add a machine** prints a command for. It takes a
minute or two and needs Node.js (and Git for Windows on Windows). Connecting
by hand still works: on the other bb run
`bb machine create --provider manual` and run the printed command here.

The invite code holds a one-time enrollment secret and expires after 15
minutes. With **Connect both ways**, whoever uses it also has your computer
join theirs, which lets them run agents on it, so use a code only on your own
computers. An invite nobody used is removed when it expires.

## Language

Peers' pages are in English, Japanese, Simplified Chinese, Traditional
Chinese, Korean, Spanish, French or German. By default they follow your
system's language and use English when that is none of these. To pick one:
Settings → Plugins → Peers → Language. Messages from bb itself (such as
connection errors) stay as bb writes them.

## CLI and agents

```sh
bb peers servers [--json]    # connected servers and whether they answer
```

A Peers thread is an ordinary thread, so agents read and message it with
`bb thread ...`. To start one: `bb thread spawn --project <id> --provider
peers --model '<server-id>|<agent>|<model>' --prompt-file <brief>`;
`bb provider models peers` lists the models. The bundled `peers` skill
teaches agents this.

## How it works

bb's machine installer stores the joined server's address and this machine's
credential in `~/.bb-machines/<server-host>/` (`config.json`, `auth.json`).
The plugin reads them there and calls the other server's HTTP API.
Credentials stay in this machine's bb processes; RPC results and thread data
never include them. The `Joined servers folder` setting (or `BB_PEERS_DIR`)
points at a different folder.

An invite is a pending manual machine on the inviting bb. Joining fetches
that bb's installer with the code's secret and runs it here. For the way
back, this computer makes its own invite and hands it, with a one-time token
from the code, to the Peers plugin on the other bb, which joins the same way.

The Peers agent is a bb provider whose bridge runs in this machine's host
daemon. Starting a Peers thread starts one on the peer, in the project with
the same git remote (or name); each message is sent there, and the bridge
follows that thread's events and replays them here as the thread's own turns,
items and requests. Approvals and questions the peer's agent raises appear
here and your answer goes back. Opening a peer thread here binds a new local
thread to it and replays its history first; a thread without a matching
project here opens in Personal. The peer's agent works in the peer's
workspace; the local thread's environment is only a placeholder bb requires.

## Limits

- The other computer must be on and reachable.
- A Peers thread follows its peer thread while bb keeps its session open.
  After bb releases an idle session, activity on the other computer shows up
  when the thread is next used here.
- A new Peers thread in a project needs a project on the peer with the same
  git remote or name.
- The plugin uses the credential bb gives an enrolled machine, which today may
  read and drive threads. If bb narrows machine credentials
  ([get-bb/bb#6374](https://github.com/get-bb/bb/issues/6374)) parts of the
  plugin may need an update. Native support is requested in
  [get-bb/bb#8598](https://github.com/get-bb/bb/issues/8598).

## Development

This plugin lives in the [bb-peers](https://github.com/eiei114/bb-peers) repository with the rest of the
Peers family; `shared/` there holds the code both plugins use.

```sh
cd plugins/peers
npm ci
npm run typecheck
bb plugin build
bb plugin install .
```

MIT License.
