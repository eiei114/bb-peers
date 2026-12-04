// Peers Plugin Sync — bring the plugins of the bb on your other computers
// connected through Peers in line with this one's. The page is a section of Settings → Plugins →
// Peers Plugin Sync; `bb peers-plugin-sync` does the same from the command line.
import { definePluginApp, experimental_lazy } from "@get-bb/plugin-sdk/app";

const SyncSection = experimental_lazy(() =>
  import("./components/sync/sync-section").then((module) => ({ default: module.SyncSection })),
);

export default definePluginApp((app) => {
  app.slots.settingsSection({ id: "sync", component: SyncSection });
});
