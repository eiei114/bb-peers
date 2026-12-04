Connect the bb on your computers with an invite code, and work in each
other's threads as ordinary threads while the agent keeps running on the
computer it belongs to.

## What you get

- **Connect with a code**: Invite a computer on one bb, Join with a code on
  the other. With Connect both ways on, each sees the other's threads.
- **New thread in…**: the sidebar's New thread button first lists every
  project on every machine of this bb, as T3 Code does, including projects
  only a connected computer's own bb has. Pick one to open the composer in
  that project on that machine, with that machine's own agents and models.
- **For other plugins**: a plugin can call its own counterpart on a
  connected computer's bb through Peers (`peer_plugin_rpc`), so TAKT Podium,
  for one, shows the other computers' TAKT.
- A **Peers** agent: or choose it in the normal composer with a model such as
  *MacBook Pro · Claude Code · Sonnet*. The thread works like any thread here
  — timeline, approvals, questions, stop — but runs on the other computer, in
  its project and workspace.
- A **Peers** sidebar listing every connected computer's threads. Click one
  to open it here as an ordinary thread with its history and keep talking to
  it.
- Each Peers thread shows which computer it runs on, in the thread list and
  above the composer.
- **Disconnect** a computer on the Peers page: bb's installer stops and
  removes the machine service this computer runs for it. Do this before
  removing the plugin, which does not stop those services itself.

## How it works

Joining runs bb's own machine installer for the other server (the one
Settings → Machines → Add a machine prints), which keeps that server's address
and this machine's credential under `~/.bb-machines/`. The plugin reads them
there and calls the other server's API. No credential reaches the browser or
the thread data. With Connect both ways, the other bb joins this one the same
way.

## Limits

- The other computer must be on and reachable (bb connect or Tailscale).
- An invite code lets whoever uses it connect to this bb (and, both ways, run
  agents on this computer); use it only on your own computers. Joining with a
  code runs the installer its address sends, so paste only codes you made
  yourself. Only HTTPS addresses are used.
- Connected computers trust each other fully; if one is compromised, the ones
  it is connected to are exposed too.
- After bb releases an idle Peers session, activity on the other computer
  shows up when the thread is next used here.
- It uses the machine credential bb gives an enrolled machine. If bb later
  narrows what machine credentials may do, parts of this plugin may stop
  working until it is updated.
