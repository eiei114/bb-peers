---
name: peers
description: Read and drive threads on another bb server that this machine has joined (for example the user's other computer), with `bb peers`. Use when the user asks about threads or sessions on their other machine or server, wants to hand work to it, wants to answer its approvals or questions, or wants to know what a thread there said or is doing.
---

# Peers

A peer server is another bb server this machine is enrolled in as an
execution machine. Its threads live on that server, not here, so
`bb thread ...` does not see them. Use `bb peers` instead.

```sh
bb peers servers                          # peer servers and whether they answer
bb peers threads <server> [--archived]    # its threads, newest first
bb peers projects <server>                # its projects and the machines (host ids) they map to
bb peers show <server> <thread-id>        # the conversation as text, plus pending requests
bb peers output <server> <thread-id>      # the thread's final output only
bb peers tell <server> <thread-id> [--model <id>] [--file <path>]... <message...>
bb peers spawn <server> --project <project-id> [--title <t>] [--machine <host-id>] [--worktree]
               [--provider <id>] [--model <id>] [--reasoning <level>] [--permission <mode>]
               [--file <path>]... <prompt...>
bb peers wait <server> <thread-id> [--timeout <seconds>]
bb peers requests <server> <thread-id>    # pending approvals and questions
bb peers approve <server> <thread-id> <request-id> [--session]
bb peers deny <server> <thread-id> <request-id>
bb peers answer <server> <thread-id> <request-id> <answer> [<answer>...]
bb peers stop <server> <thread-id>
```

`<server>` is the id from `bb peers servers`, the server machine's name, or a
unique part of either. Every command takes `--json`. `--file` paths are read
on the machine running this bb server and uploaded to the thread's project
on the other server.

## Peers threads here

A local thread whose agent (provider) is `peers` is an ordinary thread here
whose agent runs on the peer server, in the peer's project and workspace.
Read and message it with `bb thread ...` like any other thread. Its model id
is `<server-id>|<agent>|<model>`; `bb provider models peers` lists them. To
start one: `bb thread spawn --project <local-project-id> --provider peers
--model '<server-id>|<agent>|<model>' --prompt-file <brief>`; the peer must
have a project with the same git remote or name.

## Handing work to the other server

1. `bb peers projects <server>` to find the project that maps to the folder
   the work needs, and the machine it runs on.
2. `bb peers spawn <server> --project <id> "<self-contained brief>"`. The
   thread there cannot see this conversation, so the brief must say
   everything it needs. Without `--machine` it uses the project's default
   machine and workspace; with `--machine <host-id>` it works in that
   machine's checkout, or a new worktree with `--worktree`.
3. `bb peers wait <server> <thread-id>`. If it shows `[needs input]`, read
   `bb peers requests` and tell the user what it is asking.
4. `bb peers output <server> <thread-id>` for the result.

## Rules

- A spawned or messaged thread runs on the other server's machines and bills
  that server's provider accounts. Do not start or message threads there
  unless the user asked for work on that server.
- Approving, denying, or answering a remote request acts for the user. Do it
  only when the user told you to, or when it is plainly within the work they
  delegated; otherwise show the request and ask.
- Do not stop a remote thread you did not start unless the user asked.
- If a command answers that the server is offline or unreachable, the other
  computer is probably asleep; say so instead of retrying in a loop.
