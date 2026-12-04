// Peers Plugin Sync's backend. This computer brings the plugins of the bb on the
// computers Peers connects it to in line with its own, and takes the plugins
// another computer syncs to it:
// - syncing (lib/sync.ts): compare each computer's plugins with these, then
//   send what differs, by the page's Sync buttons, `bb peers-plugin-sync push`,
//   or on its own when automatic syncing is on;
// - receiving (lib/receive.ts): the peer_* methods Peers Plugin Sync on the
//   other computer calls through Peers.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { PROTOCOL, rpcContract } from "./contract";
import { registerCli } from "./lib/cli";
import { installedRows } from "./lib/local";
import { createReceiver } from "./lib/receive";
import { languageSetting } from "./lib/shared/language";
import { createSyncer, parseExclude } from "./lib/sync";

const autoSyncSetting = {
  type: "boolean" as const,
  label: "Sync automatically",
  description:
    "Sync every connected computer to this computer's plugins on its own: a minute after one is installed, updated, turned on or off, or edited in its folder, and every half hour for a computer that was offline. Off: only when you press Sync. A plugin a computer has from another kind of source is never replaced on its own.",
  default: false,
};

const excludeSetting = {
  type: "string" as const,
  label: "Don't sync",
  description: "Ids of plugins to keep on this computer only, separated by commas (for example usage-meter, pi-updates).",
  default: "",
};

export default function plugin(bb: BbPluginApi) {
  // Settings → Plugins → Peers Plugin Sync. The app reads the language.
  const settings = bb.settings.define({
    language: languageSetting,
    autoSync: autoSyncSetting,
    exclude: excludeSetting,
  });

  let version: string | null = null;
  const selfVersion = async () => {
    if (version === null) {
      version = (await installedRows(bb)).find((row) => row.id === bb.pluginId)?.version ?? "0.0.0";
    }
    return version;
  };

  const receiver = createReceiver(bb, { protocol: PROTOCOL, selfVersion });
  const syncer = createSyncer(bb, {
    exclude: async () => parseExclude((await settings.get()).exclude),
    autoSync: async () => (await settings.get()).autoSync,
  });

  bb.rpc.register(rpcContract, {
    status: (input) => syncer.status(input?.refresh === true),
    sync: async (input) =>
      ({
        jobId: syncer.start({
          serverId: input.serverId ?? null,
          pluginIds: input.pluginIds ?? null,
          replace: input.replace ?? [],
          trigger: "manual",
        }).jobId,
      }),
    ...receiver.handlers,
  });

  bb.background.service("auto-sync", {
    start: (signal) => syncer.autoLoop(signal),
  });

  registerCli(bb, syncer);
}
