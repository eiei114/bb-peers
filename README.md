# bb-plugin-peers

See and drive the threads of your other [bb](https://github.com/get-bb/bb)
servers — for example the bb on your Mac and the one on your Windows PC — from
either one, without switching servers.

- **Peers** page: its sidebar lists every peer server's threads, newest
  first, with bb's status dots, updated live.
- Open a thread to read the conversation — messages, commands with their
  output, file changes as diffs, tool calls, and finished turns that expand
  into their steps — and to keep working in it: send follow-ups with files
  and a model choice, approve or deny its requests, answer its questions,
  stop it. Opening a thread marks it read on its server. **Open on …** jumps
  to the full thread there.
- **+** next to a server starts a new thread there: project, machine,
  checkout or new worktree, agent, model, reasoning, permissions, files.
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
The plugin's server code reads them there and calls the other server's HTTP
API (threads, timeline, send, stop, read, interactions, projects, hosts,
execution options, attachments). A background service keeps one WebSocket
change stream per peer open and tells the page when something changed; when
a stream is down the page polls instead. Credentials stay in the bb server
process; RPC results never include them. The `Joined servers folder` setting
(or `BB_PEERS_DIR`) points at a different folder.

## Limits

- Remote threads live on the Peers page, not in bb's own thread list, and
  open in the Peers view rather than bb's native thread view. That view
  covers messages, commands, diffs, tools, approvals and questions; plugin
  specific requests and some rich rows link to the thread on its server.
- The other computer must be on and reachable (bb connect or a private
  route).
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
