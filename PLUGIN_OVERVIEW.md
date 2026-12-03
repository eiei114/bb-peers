See the threads of your other bb servers — say, the bb on your laptop and the
one on your desktop — from either one, and keep working in them without
switching servers.

## What you get

- A **Peers** page whose sidebar lists every peer server's threads, newest
  first, with the same status dots as bb's own list, updated live.
- Open a thread to read it — messages, commands and their output, file
  changes as diffs, tool calls, turns that expand into their steps — and keep
  working in it: follow-ups with files and a model choice, approvals,
  answers to the agent's questions, stop. **Open on …** jumps to the full
  thread on that server.
- **+** next to a server starts a new thread there with the project,
  machine, checkout or worktree, agent, model, reasoning and permissions you
  pick.
- `bb peers` for agents and terminals: list servers and threads, show a
  conversation, send a message, spawn a thread, wait for it, read its output,
  approve, deny or answer its requests.

## How it works

A server is a peer when this machine has joined it as an execution machine:
on the other bb run `bb machine create --provider manual` (or Settings →
Machines → Add a machine) and run the printed command here. bb's installer
keeps that server's address and this machine's credential under
`~/.bb-machines/`; the plugin reads them there and calls the other server's
API from this bb server. Nothing is stored by the plugin and no credential
reaches the browser. Join in both directions to see each server's threads
from the other.

## Limits

- Remote threads open in the Peers view, not in bb's own thread list and
  thread view. Plugin-specific requests link to the thread on its server.
- The other computer must be on and reachable (bb connect or a private
  route).
- It uses the machine credential bb gives an enrolled machine. If bb later
  narrows what machine credentials may do, parts of this plugin may stop
  working until it is updated.
