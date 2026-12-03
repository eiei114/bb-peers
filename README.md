# bb-plugin-linked-servers

See and drive the threads of your other [bb](https://github.com/get-bb/bb)
servers — for example the bb on your Mac and the one on your Windows PC — from
either one, without switching servers.

- **Linked servers** page: its sidebar lists every linked server's threads,
  newest first, with bb's status dots. Open one to read the conversation, send
  follow-ups, or stop it. **Open on <server>** jumps to the full thread there.
- **+** next to a server starts a new thread there in one of its projects.
- `bb linked` for agents and terminals (see below).

## Setup

A server is *linked* when this machine has joined it as an execution machine.

1. On the other bb: `bb machine create --provider manual` (or Settings →
   Machines → Add a machine). Run the printed command on this computer.
2. Install the plugin here: `bb plugin install linked-servers@bb-community`
   (or from a checkout: `bb plugin install .`).
3. To see this server's threads from the other one too, repeat both steps in
   the other direction.

bb connect (both servers signed in to the same getbb.app account) is the
easiest route between the two; a Tailscale or LAN route works too.

## CLI

```sh
bb linked servers
bb linked threads <server> [--archived]
bb linked projects <server>
bb linked show <server> <thread-id>
bb linked output <server> <thread-id>
bb linked tell <server> <thread-id> <message...>
bb linked spawn <server> --project <project-id> [--title <t>] [--provider <id>] [--model <id>] <prompt...>
bb linked wait <server> <thread-id> [--timeout <seconds>]
bb linked stop <server> <thread-id>
```

`<server>` is the id from `bb linked servers`, the server machine's name, or a
unique part of either. Every command takes `--json`. The bundled
`linked-servers` skill teaches agents to delegate with `spawn`, `wait` and
`output`.

## How it works

bb's machine installer stores the joined server's address and this machine's
credential in `~/.bb-machines/<server-host>/` (`config.json`, `auth.json`).
The plugin's server code reads them there and calls the other server's HTTP
API (`/api/v1/threads`, `/timeline`, `/send`, `/stop`, `/projects`, `/hosts`).
Credentials stay in the bb server process; RPC results never include them.
The `Joined servers folder` setting (or `BB_LINKED_SERVERS_DIR`) points at a
different folder.

## Limits

- The conversation view is simplified: messages render with bb's Markdown,
  tool calls and system rows as collapsible text, latest page only.
- Remote threads do not appear in bb's own thread list; they live on the
  Linked servers page.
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
