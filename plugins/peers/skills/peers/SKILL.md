---
name: peers
description: Run threads on the user's other computers (other bb servers this bb is connected to with the Peers plugin). Use when the user asks to hand work to their other machine, or asks which machines are connected.
---

# Peers

A peer server is another bb server this machine has joined with Peers (for
example the user's other computer). Its own threads live on that server.

```sh
bb peers servers [--json]    # connected servers and whether they answer
bb peers route <server> tailscale|bb-connect|auto   # reach one only one way, or either
```

Change the route only when the user asks for it.

## Peers threads

A local thread whose agent (provider) is `peers` is an ordinary thread here
whose agent runs on the peer server, in the peer's project and workspace.
Read, message, wait for and stop it with `bb thread ...` like any other
thread.

To hand work to the other computer, start one:

```sh
bb provider models peers     # models are '<server-id>|<agent>|<model>'
bb thread spawn --project <local-project-id> --provider peers \
  --model '<server-id>|<agent>|<model>' --prompt-file <brief>
```

The peer must have a project with the same git remote or name as the local
project. The thread there cannot see this conversation, so the brief must say
everything it needs.

## Rules

- A Peers thread runs on the other computer and bills that server's provider
  accounts. Start or message one only when the user asked for work there.
- Approving, denying, or answering a request from a Peers thread acts for the
  user. Do it only when the user told you to, or when it is plainly within
  the work they delegated; otherwise show the request and ask.
- Connecting computers (invite codes) is for the user to do on the Peers
  page; do not create or use invite codes yourself.
- `bb peers disconnect <server> --yes` stops and removes this computer's
  machine service for a peer. Run it only when the user asked to disconnect
  that computer.
- If a peer answers that it is offline or unreachable, the other computer is
  probably asleep; say so instead of retrying in a loop.
