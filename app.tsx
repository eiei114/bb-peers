// All machines — a sidebar thread list for every machine: this computer's
// threads and, with the Peers plugin, its peers', newest first.
import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { AllMachinesThreadList } from "@/components/thread-list";

export default definePluginApp((app) => {
  app.slots.experimental_threadList({
    id: "all-machines",
    title: "All machines",
    description: "This computer's threads and its peers', newest first, with each thread's project, machine and agent.",
    component: AllMachinesThreadList,
  });
});
