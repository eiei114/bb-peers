# Peers Plugin Sync

Part of the [Peers family](https://github.com/eiei114/bb-peers) of [bb](https://github.com/get-bb/bb) plugins.

Brings the plugins of the bb on your other computers in line with this
one's. The computer you sync from is the base: every computer
[Peers](https://github.com/eiei114/bb-peers/tree/main/plugins/peers) connects
it to gets the same plugins, at the same version, each on or off as it is
here.

- A plugin installed from a folder (one you develop, or a copy) goes over as
  its files. Only the files that computer lacks are sent; bb's own npm there
  installs its dependencies, and bb there installs it from the copy in
  `~/.bb-peers-plugin-sync/plugins/<id>/`.
- A plugin installed from Git or npm goes by the same source: bb there
  installs it, or updates it to this version.
- Whether each plugin is on or off follows this computer.

It leaves alone:

- plugins only the other computer has (they are listed as **Only there**);
- plugin settings and stored data;
- the plugins included with bb;
- the plugins listed in **Don't sync**.

## Setup

Peers Plugin Sync needs [Peers](https://github.com/eiei114/bb-peers/tree/main/plugins/peers)
0.3.0 or later on every computer, and Peers Plugin Sync itself on each of
them. Install it once on every computer:

```sh
bb plugin install git:https://github.com/eiei114/bb-peers@^0.1.0 --tag-prefix peers-plugin-sync/ --plugin peers-plugin-sync
```

A computer without it shows this command on the page. After that, syncing
updates Peers Plugin Sync there too.

## Syncing

Settings → Plugins → Peers Plugin Sync lists each connected computer and, for
every plugin, what syncing would do there: **Not there**, **Update**,
**Turn on**, **Turn off**, **Same**, **Other source** or **Only there**.
**Sync all** syncs every computer; **Sync** on a computer syncs that one.

Turn on **Sync automatically** to sync without pressing anything: a minute
after a plugin here is installed, updated, turned on or off, or edited in its
folder, and every half hour for a computer that was offline. It is off by
default.

### Other source

A plugin from Git or npm here that the other computer has from a folder, at
another version, is marked **Other source**. Syncing does not touch it on its
own: changing its source means removing the plugin there first, and bb
removes its settings and stored data with it. **Replace** on that row does it
after you confirm. The same goes for a plugin bb there cannot update from its
own source (below): the sync reports it, and offers Replace.

The other mixes need no Replace:

- the same version is there already, from another source: it counts as
  **Same**;
- a plugin from a folder here that the other computer has from Git or npm:
  bb there updates it from its own source to this version;
- a plugin from a folder here and a folder there (one being developed
  there): the other computer gets this computer's files, and bb moves the
  plugin to the copy, keeping its settings.

### From the command line

```sh
bb peers-plugin-sync status            # each computer against this one
bb peers-plugin-sync push              # sync every computer and wait
bb peers-plugin-sync push --machine "Mac mini" --plugin usage-meter
bb peers-plugin-sync push --plugin takt-podium --replace takt-podium
bb peers-plugin-sync job --wait        # the sync running now, or the last one
```

Add `--json` for machine-readable output.

## Settings

- **Sync automatically**: off by default.
- **Don't sync**: plugin ids to keep on this computer only, separated by
  commas.
- **Language**: the page's language.

## Language

The page is in English, Japanese, Simplified Chinese, Traditional Chinese,
Korean, Spanish, French or German. By default it follows your system's
language and uses English when that is none of these. To pick one: Settings →
Plugins → Peers Plugin Sync → Language.

## Development

This plugin lives in the [bb-peers](https://github.com/eiei114/bb-peers)
repository with the rest of the Peers family; `shared/` there holds the code
the plugins share.

```sh
cd plugins/peers-plugin-sync
npm ci
npm run typecheck
npm test
bb plugin build
bb plugin install .
```

MIT License.
