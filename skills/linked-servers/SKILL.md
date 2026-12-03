---
name: linked-servers
description: Read and drive threads on another bb server that this machine has joined (for example the user's other computer), with `bb linked`. Use when the user asks about threads or sessions on their other machine or server, wants to hand work to it, or wants to know what a thread there said or is doing.
---

# Linked servers

A linked server is another bb server this machine is enrolled in as an
execution machine. Its threads live on that server, not here, so
`bb thread ...` does not see them. Use `bb linked` instead.

```sh
bb linked servers                         # linked servers and whether they answer
bb linked threads <server>                # its threads, newest first
bb linked projects <server>               # its projects and the machines they map to
bb linked show <server> <thread-id>       # the conversation as text
bb linked output <server> <thread-id>     # the thread's final output only
bb linked tell <server> <thread-id> <message...>
bb linked spawn <server> --project <project-id> [--title <t>] [--provider <id>] [--model <id>] <prompt...>
bb linked wait <server> <thread-id> [--timeout <seconds>]
bb linked stop <server> <thread-id>
```

`<server>` is the id from `bb linked servers`, the server machine's name, or a
unique part of either. Every command takes `--json`.

## Handing work to the other server

1. `bb linked projects <server>` to find the project that maps to the folder
   the work needs.
2. `bb linked spawn <server> --project <id> "<self-contained brief>"`. The
   thread there cannot see this conversation, so the brief must say
   everything it needs.
3. `bb linked wait <server> <thread-id>` and then
   `bb linked output <server> <thread-id>` for the result.

## Rules

- A spawned or messaged thread runs on the other server's machines and bills
  that server's provider accounts. Do not start or message threads there
  unless the user asked for work on that server.
- Do not stop a remote thread you did not start unless the user asked.
- If a command answers that the server is unreachable, the other computer is
  probably asleep or offline; say so instead of retrying in a loop.
