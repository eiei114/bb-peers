import assert from "node:assert/strict";
import { test } from "node:test";
import { applyOrder, isSafeRelativePath, needsWork, planFor, type PluginState } from "./plan.ts";

const SELF = "peers-plugin-sync";

function plugin(id: string, extra: Partial<PluginState> = {}): PluginState {
  return {
    id,
    name: id,
    version: "1.0.0",
    enabled: true,
    status: "running",
    kind: "path",
    source: `path:/plugins/${id}`,
    subdirectory: null,
    digest: `digest-${id}`,
    ...extra,
  };
}

function only(local: PluginState[], remote: PluginState[], exclude: string[] = []) {
  return planFor(local, remote, { exclude: new Set(exclude), selfId: SELF }).map((item) => [item.pluginId, item.action, item.note]);
}

test("a folder plugin the other computer lacks is installed; one only there is left alone", () => {
  assert.deepEqual(only([plugin("a")], [plugin("z")]), [
    ["a", "install", null],
    ["z", "remote-only", null],
  ]);
});

test("a synced copy with the same files is the same; other files update it", () => {
  assert.deepEqual(only([plugin("a")], [plugin("a")]), [["a", "same", null]]);
  assert.deepEqual(only([plugin("a")], [plugin("a", { digest: "older" })]), [["a", "update", null]]);
});

test("a folder of the other computer's own is updated from this one (bb moves it, keeping its settings)", () => {
  assert.deepEqual(only([plugin("a")], [plugin("a", { digest: null })]), [["a", "update", "folder-there"]]);
});

test("only whether it is on differs: turn it on or off there", () => {
  assert.deepEqual(only([plugin("a", { enabled: false })], [plugin("a")]), [["a", "disable", null]]);
  assert.deepEqual(only([plugin("a")], [plugin("a", { enabled: false })]), [["a", "enable", null]]);
});

test("Git or npm there: the same version is fine, another one is updated by bb there", () => {
  const managed = { kind: "managed" as const, source: "git:https://example.com/a.git", digest: null };
  assert.deepEqual(only([plugin("a")], [plugin("a", managed)]), [["a", "same", "other-source"]]);
  assert.deepEqual(only([plugin("a", { version: "1.1.0" })], [plugin("a", managed)]), [["a", "update", "managed-there"]]);
});

test("a Git plugin here against a folder there needs Replace unless the versions match", () => {
  const managed = { kind: "managed" as const, source: "git:https://example.com/a.git", digest: null };
  assert.deepEqual(only([plugin("a", { ...managed, version: "2.0.0" })], [plugin("a")]), [["a", "replace", "folder-there"]]);
  assert.deepEqual(only([plugin("a", managed)], [plugin("a")]), [["a", "same", "other-source"]]);
});

test("the same Git source updates to this version", () => {
  const managed = { kind: "managed" as const, source: "git:https://example.com/a.git", digest: null };
  assert.deepEqual(only([plugin("a", { ...managed, version: "1.2.0" })], [plugin("a", managed)]), [["a", "update", null]]);
});

test("Peers Plugin Sync itself is never replaced", () => {
  const managed = { kind: "managed" as const, source: "git:https://example.com/s.git", digest: null };
  assert.deepEqual(only([plugin(SELF, { version: "0.2.0" })], [plugin(SELF, managed)]), [[SELF, "update", "self"]]);
  assert.deepEqual(only([plugin(SELF, { ...managed, version: "0.2.0" })], [plugin(SELF)]), [[SELF, "skip", "self"]]);
});

test("excluded plugins are skipped", () => {
  assert.deepEqual(only([plugin("a")], [], ["a"]), [["a", "skip", "excluded"]]);
});

test("Replace happens only on request, and Peers Plugin Sync goes last", () => {
  const managed = { kind: "managed" as const, source: "git:https://example.com/a.git", digest: null };
  const [item] = planFor([plugin("a", { ...managed, version: "2.0.0" })], [plugin("a")], { exclude: new Set(), selfId: SELF });
  assert.equal(needsWork(item, new Set()), false);
  assert.equal(needsWork(item, new Set(["a"])), true);
  assert.deepEqual(
    applyOrder([{ pluginId: SELF }, { pluginId: "a" }, { pluginId: "b" }], SELF).map((entry) => entry.pluginId),
    ["a", "b", SELF],
  );
});

test("file paths stay inside the plugin's folder", () => {
  for (const ok of ["package.json", "lib/a.ts", "assets/icon.svg", ".gitignore"]) assert.equal(isSafeRelativePath(ok), true, ok);
  for (const bad of ["", "/etc/passwd", "../x", "a/../../x", "a\\b", "C:/x", "a//b", "./a", "node_modules/x", "a/.git/config"]) {
    assert.equal(isSafeRelativePath(bad), false, bad);
  }
});
