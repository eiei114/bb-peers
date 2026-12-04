Brings the plugins of the bb on your other computers, connected through
Peers, in line with this one's: the same plugins, at the same version, each on
or off as it is here.

## What you get

- A page in Settings → Plugins that lists each connected computer and what
  syncing would do there for every plugin: install, update, turn on or off,
  or nothing.
- **Sync all**, or **Sync** for one computer. A setting (off by default)
  syncs on its own a minute after a plugin here changes.
- A plugin from a folder goes over as its files, only the ones that computer
  lacks; bb's own npm there installs its dependencies.
- A plugin from Git or npm goes by the same source; bb there installs or
  updates it.
- Plugins only the other computer has, plugin settings and the plugins
  included with bb are left alone. A **Don't sync** setting keeps plugins on
  this computer only.
- `bb peers-plugin-sync status`, `push` and `job` for agents and scripts.

## How it works

Peers Plugin Sync on each computer talks to Peers Plugin Sync on the others
through Peers (`peer_plugin_rpc`), which keeps each computer's credentials to
itself. The computer that syncs asks each one what it has, compares, and sends
what differs. The other computer keeps folder plugins it received in
`~/.bb-peers-plugin-sync/plugins/` and installs them from there as folder
plugins, so removing Peers Plugin Sync keeps them working. Installs run one at
a time as jobs the sending computer follows. Peers Plugin Sync itself is
synced last, since installing it restarts it.

## Limits

- Needs Peers 0.3.0 or later, and Peers Plugin Sync installed once by hand,
  on every computer.
- A plugin a computer has from another kind of source (a folder there for a
  Git or npm plugin here, or a Git or npm plugin there that bb there cannot
  update) is replaced only when you press Replace, which removes its settings
  there.
- Plugin settings are not synced.
