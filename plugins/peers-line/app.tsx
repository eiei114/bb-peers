// Peers Line — a sidebar thread list whose rows show the project and status,
// the title, and the machine and agent: this computer's threads and, with the
// Peers plugin, its peers', newest first.
import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { PeersLineThreadList } from "@/components/thread-list";

export default definePluginApp((app) => {
  app.slots.experimental_threadList({
    id: "peers-line",
    title: "Peers Line",
    description: "Three lines per thread: project and status, title, machine and agent. This computer's threads and its peers', newest first.",
    component: PeersLineThreadList,
  });
});
