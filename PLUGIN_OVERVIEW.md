Work in the threads of your other bb servers — say, the bb on your laptop and
the one on your desktop — from either one, as ordinary threads, while the
agent keeps running on the other computer.

## What you get

- A **Peers** agent: choose it in the normal composer with a model such as
  *MacBook Pro · Claude Code · Sonnet*. The thread works like any thread here
  — timeline, approvals, questions, stop — but runs on the other computer, in
  its project and workspace.
- A **Peers** panel listing every peer server's threads, newest first, with
  bb's status dots. Click one to open it here as an ordinary thread with its
  history and keep talking to it.
- An **All machines** thread list for the sidebar: this computer's threads and
  every peer's in one list, newest first, each row showing the project, the
  machine and the agent.
- Each Peers thread shows which computer it runs on, in the thread list and
  above the composer.
- A read-only Peers view of any peer thread, and **+** to start a new thread
  there with the project, machine, workspace, agent, model and permissions
  you pick.
- `bb peers` for agents and terminals: list servers and threads, show a
  conversation, send a message, spawn a thread, wait for it, read its output,
  approve, deny or answer its requests.

## How it works

A server is a peer when this machine has joined it as an execution machine:
on the other bb run `bb machine create --provider manual` (or Settings →
Machines → Add a machine) and run the printed command here. bb's installer
keeps that server's address and this machine's credential under
`~/.bb-machines/`; the plugin reads them there and calls the other server's
API. No credential reaches the browser or the thread data. Join in both
directions to work from either side.

## Limits

- The other computer must be on and reachable (bb connect or a private
  route).
- After bb releases an idle Peers session, activity on the other computer
  shows up when the thread is next used here.
- The local project must match one on the peer (same git remote or name).
- It uses the machine credential bb gives an enrolled machine. If bb later
  narrows what machine credentials may do, parts of this plugin may stop
  working until it is updated.
