See the threads of your other bb servers — say, the bb on your laptop and the
one on your desktop — from either one, and keep working in them without
switching servers.

## What you get

- A **Linked servers** page whose sidebar lists every linked server's threads,
  newest first, with the same status dots as bb's own list.
- Open a thread to read its conversation, send follow-ups, or stop it. **Open
  on …** jumps to the full thread on that server.
- **+** next to a server starts a new thread there in one of its projects.
- `bb linked` for agents and terminals: list servers and threads, show a
  conversation, send a message, spawn a thread, wait for it, read its output.

## How it works

A server is linked when this machine has joined it as an execution machine:
on the other bb run `bb machine create --provider manual` (or Settings →
Machines → Add a machine) and run the printed command here. bb's installer
keeps that server's address and this machine's credential under
`~/.bb-machines/`; the plugin reads them there and calls the other server's
API from this bb server. Nothing is stored by the plugin and no credential
reaches the browser. Join in both directions to see each server's threads
from the other.

## Limits

- Conversations are shown in a simplified view: messages render as in bb,
  tool calls and system rows as collapsible text. Use **Open on …** (the server's name) for
  the full thread.
- The other computer must be on and reachable (bb connect or a private
  route).
- It uses the machine credential bb gives an enrolled machine. If bb later
  narrows what machine credentials may do, parts of this plugin may stop
  working until it is updated.
