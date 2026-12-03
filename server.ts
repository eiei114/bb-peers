// All machines has no backend of its own: the list reads bb's sidebar data in
// the app and asks the Peers plugin for other machines' threads.
import type { BbPluginApi } from "@get-bb/plugin-sdk";

export default function plugin(_bb: BbPluginApi) {}
