# bb-peers

The Peers family of [bb](https://github.com/get-bb/bb) plugins: use the bb
on your computers together.

| Plugin | What it does |
| --- | --- |
| [Peers](plugins/peers) | Connects the bb on your computers with an invite code, two or more at a time, over bb connect, Tailscale or both. Their threads open here as ordinary threads and keep running on their own computer; the Peers agent starts new ones there. |
| [Peers Line](plugins/peers-line) | A sidebar thread list with every computer's threads in one list, with sections for working, snoozed and settled threads. Works without Peers, for this computer's threads. |
| [Peers Plugin Sync](plugins/peers-plugin-sync) | Brings the plugins of the bb on your other computers in line with this one's: the same plugins, at the same version, each on or off as it is here. Folder plugins go over as their files; Git and npm plugins by their source. Needs Peers. |

Each is a separate plugin with its own version; install the ones you want.

## Install

```sh
bb plugin install peers@bb-community
bb plugin install peers-line@bb-community
```

From this repository:

```sh
bb plugin install git:https://github.com/eiei114/bb-peers --plugin peers
bb plugin install ./plugins/peers-line      # from a checkout
bb plugin install git:https://github.com/eiei114/bb-peers@^0.1.0 --tag-prefix peers-plugin-sync/ --plugin peers-plugin-sync
```

## Layout

```
.bb/plugins.json            the plugins bb finds here
plugins/peers/              Peers
plugins/peers-line/         Peers Line
plugins/peers-plugin-sync/  Peers Plugin Sync
shared/                     code the plugins share (language detection, i18n)
scripts/                    sync-shared.mjs
```

Each plugin directory is a complete plugin with its own `package.json`,
lockfile and `node_modules`, and bb refuses a plugin whose code imports from
outside its directory. So:

- `shared/` is copied into each plugin's `lib/shared/` by
  `npm run sync-shared`, and the copies are committed. Edit `shared/`, never a
  copy; `npm run typecheck` fails while a copy is out of date. Files in
  `shared/` import no packages.
- Peers Line uses Peers' types (`import type` from `../peers/...`), which
  leave no import behind, so a change to Peers' RPC breaks Peers Line's type
  check but never its code: the two can be installed at different versions.

## Development

```sh
npm run setup       # npm ci in each plugin
npm run sync-shared # after editing shared/
npm run typecheck
npm run build       # bb plugin build in each plugin
```

Then `bb plugin install ./plugins/<name>` once, and `bb plugin reload <id>`
after each build.

## Releases

Each plugin is tagged on its own, with its directory name as the prefix:
`peers/v1.2.3`, `peers-line/v1.2.3`, `peers-plugin-sync/v1.2.3`.

MIT License.
