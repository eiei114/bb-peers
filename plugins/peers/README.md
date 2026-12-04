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
- **Three or more computers in one go**: when the inviting computer is
  already connected to others, **Also connect it to this computer's other
  computers** (on by default) connects the new one with each of them too,
  both ways.
- **bb connect and Tailscale**: a computer reachable both ways is reached by
  whichever answers, Tailscale first, and Peers moves to the other when one
  stops answering. Or pick one: **Connect by** → *Tailscale only* or *bb
  connect only* next to the computer on the Peers page.
- **New thread in…**: the sidebar's **New thread** button (and its shortcut)
  first asks where, as in T3 Code: every project on every machine of this bb
  (this computer, and each connected computer joined to it as a machine),
  with the machine and folder, filtered as you type. Pick one and the
  new-thread composer opens in that project on that machine; bb's own
  machine and model pickers then show that machine's agents and models. A
  project only a connected computer's own bb has is listed too: picking it
  adds its folder on that computer to this bb, once, to the project here with
  the same git remote (or name) or as a new project. Shift-click opens bb's
  own New thread screen, Ctrl/Cmd-click opens it in a split. This draws bb's
  Rail navigation with its own New thread button, so it applies while
  Settings → Appearance → Navigation is *Automatic* or *Rail (New thread
  in…)*.
- **Peers agent**: or pick **Peers** as the agent in the normal new-thread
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
signed in to the same getbb.app account), Tailscale, or both.

### Tailscale

For a route over your tailnet, set up bb's Tailscale plugin on each computer:

```sh
bb plugin install tailscale
bb tailscale setup     # bb tailscale status says what is missing
```

It publishes bb with Tailscale Serve at `https://<machine>.<tailnet>.ts.net`
(on bb's own port, such as `:38886`, when something else has 443). Tailscale
needs MagicDNS and HTTPS certificates on in the tailnet. The tailnet's access
rules are the boundary for this route, so keep it to your own devices.

Peers learns each connected computer's routes from that computer's bb (Settings
→ Machines → How devices reach this server) a few minutes apart, and uses
the best one that answers: Tailscale, then bb connect, then a domain of its
own. Over Tailscale a thread list also updates live; over
bb connect it is checked every few seconds instead. `bb peers servers` and the
Peers page say which way each computer is reached now.

To reach a computer only one way, choose it under **Connect by** next to the
computer on the Peers page, or run `bb peers route <server> tailscale` (or
`bb-connect`, or `auto` to go back). Peers then uses only that way and does
not move to the other when it stops answering. The choice is kept in
`peers-route-choice.json` in that computer's folder under `~/.bb-machines`.

Peers sends this computer's machine key only over HTTPS. A computer that joined
through bb connect can use that computer's Tailscale address as well; one that
joined through Tailscale uses Tailscale only, since bb connect needs a pass bb
gives when joining through it. Keep bb connect first in Settings → Machines →
How devices reach this server so invites join through it and get both.

On a Mac with the Tailscale app from the App Store or tailscale.com, bb's
Tailscale plugin can fail with "Couldn't read Tailscale status: Unexpected
token 'T'": the app answers as a command-line tool only in a terminal. Tell it
to in bb's environment, then run the setup again:

```sh
npx bb-app env set TAILSCALE_BE_CLI 1
```

Joining runs bb's own machine installer for the other server, the same one
Settings → Machines → **Add a machine** prints a command for. It takes a
minute or two and needs Node.js (and Git for Windows on Windows). Connecting
by hand still works: on the other bb run
`bb machine create --provider manual` and run the printed command here.

The invite code holds a one-time enrollment secret and expires after 15
minutes. With **Connect both ways**, whoever uses it also has your computer
join theirs, which lets them run agents on it, so use a code only on your own
computers. With **Also connect it to this computer's other computers**, the
same goes for each of those. An invite nobody used is removed when it expires.

Joining with a code runs the installer that the address in it sends, as
running the command **Add a machine** prints would. Paste only codes you made
yourself on your own computers: a code from someone else can run anything on
this computer. Peers takes only codes for an HTTPS address (bb connect and
Tailscale both are) and sends this computer's key only over HTTPS, without
following redirects.

## Disconnecting

**Disconnect** next to a computer on the Peers page (or
`bb peers disconnect <server> --yes`) runs bb's installer the other way: it
stops the machine service this computer runs for that computer, takes it out
of start-up, and deletes its folder under `~/.bb-machines`, credentials
included. On Windows it uses the copy of the installer in that folder; on
macOS and Linux it uses the one this bb serves, so it works while the other
computer is asleep or gone.

Disconnecting is one way. If the other computer also connected to this one,
disconnect it in Peers there. The other bb keeps this computer under
Settings → Machines, offline, until you remove it there.

Removing the Peers plugin does not stop the machine services it installed (bb
does not tell a plugin it is being removed), so disconnect each computer
first. To remove one by hand: on Windows run
`node "%USERPROFILE%\.bb-machines\<server>\install-machine-windows.mjs" --uninstall --host-id <id>`;
on macOS and Linux run bb's `install.sh --uninstall --host-id <id>`. The id is
`hostId` in that folder's `auth.json`.

## Language

Peers' pages are in English, Japanese, Simplified Chinese, Traditional
Chinese, Korean, Spanish, French or German. By default they follow your
system's language and use English when that is none of these. To pick one:
Settings → Plugins → Peers → Language. Messages from bb itself (such as
connection errors) stay as bb writes them.

## CLI and agents

```sh
bb peers servers [--json]    # connected servers and whether they answer
bb peers route <server> tailscale|bb-connect|auto   # reach one only one way, or either
bb peers disconnect <server> --yes [--json]   # remove this computer's machine service for it
```

A Peers thread is an ordinary thread, so agents read and message it with
`bb thread ...`. To start one: `bb thread spawn --project <id> --provider
peers --model '<server-id>|<agent>|<model>' --prompt-file <brief>`;
`bb provider models peers` lists the models. The bundled `peers` skill
teaches agents this.

## How it works

bb's machine installer stores the joined server's address and this machine's
credential in `~/.bb-machines/<server-host>/` (`config.json`, `auth.json`).
The plugin reads them there and calls the other server's HTTP API. The other
routes it learns from that server (`/api/v1/system/config`) go in
`peers-routes.json` beside them, with the server's id, which each route must
answer with before it is used.
Credentials stay in this machine's bb processes; RPC results and thread data
never include them. The `Joined servers folder` setting (or `BB_PEERS_DIR`)
points at a different folder.

An invite is a pending manual machine on the inviting bb. Joining fetches
that bb's installer with the code's secret and runs it here. For the way
back, this computer makes its own invite and hands it, with a one-time token
from the code, to the Peers plugin on the other bb, which joins the same way.
To connect with the inviting computer's other computers too, this computer
then asks it, with the same token, for an invite from each of them (it
asks each one for a both-ways invite), and joins them one at a time.

The Peers agent is a bb provider whose bridge runs in this machine's host
daemon. Starting a Peers thread starts one on the peer, in the project with
the same git remote (or name); each message is sent there, and the bridge
follows that thread's events and replays them here as the thread's own turns,
items and requests. Approvals and questions the peer's agent raises appear
here and your answer goes back. A permission mode the peer's agent does not
take (TAKT takes only accept-edits and full) is not sent, so the peer thread
keeps its own. Opening a peer thread here binds a new local thread to it, with
the permission mode it runs with there, and replays its history first; a
thread without a matching project here opens in Personal. The peer's agent
works in the peer's workspace; the local thread's environment is only a
placeholder bb requires.

**New thread in…** lists this bb's projects on each machine they have a
folder on (`hosts.list`, `projects.list`), and asks each connected
computer's own bb for its projects, matched to the machine here with the same
name. Picking one opens bb's composer with that project and machine
(`toCompose({ projectId, hostId })`), so the thread is an ordinary thread of
this bb run by that machine's own agent; if the composer was on the Peers
agent, it moves to the project's default agent on that machine, or the
machine's first one.

Other plugins reach their own counterpart on a connected computer through
Peers: `peer_plugin_servers` lists the computers (with each one's own machine
there and its machine here, when it joined this bb too), and
`peer_plugin_rpc` calls one of the calling plugin's rpc methods on the plugin
with the same id on that computer's bb, with this computer's machine
credential. Only plugins may call it (`bb.sdk.plugins.callRpc`), and only
their own counterpart; a failure there comes back with bb's error code
(`plugin_not_found` when that bb lacks the plugin). [TAKT
Podium](https://github.com/eiei114/bb-plugin-takt-podium) uses it to show the
other computers' TAKT.

## Limits

- The other computer must be on and reachable.
- Connected computers trust each other fully: a computer that joined this bb
  can run agents on it. If one of them is compromised, treat the computers it
  is connected to as exposed too. **Also connect it to this computer's other
  computers** connects more of them.
- A Peers thread follows its peer thread while bb keeps its session open.
  After bb releases an idle session, activity on the other computer shows up
  when the thread is next used here.
- A new Peers thread in a project needs a project on the peer with the same
  git remote or name.
- A thread started on a connected computer from **New thread in…** belongs
  to this bb (the computer runs it as one of this bb's machines), so it does
  not show in that computer's own bb. To hand work to the other computer's
  own bb, use the Peers agent.
- **New thread in…** draws the Rail column with bb's own Rail through an SDK
  hook bb marks for removal; if a bb update drops it, switch Settings →
  Appearance → Navigation back to *Rail*.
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
