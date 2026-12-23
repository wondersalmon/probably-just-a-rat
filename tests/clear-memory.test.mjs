import assert from "node:assert/strict";
import test from "node:test";
import { ClearMemoryDialog } from "../scripts/foundry/clear-memory.js";
import { runtimeHost } from "./helpers/runtime.mjs";

function fixture(answer) {
  const { host } = runtimeHost();
  const calls = [];
  const dialogs = [];
  host.foundry.applications.api.DialogV2 = {
    wait: async options => {
      dialogs.push(options);
      return typeof answer === "function" ? answer() : answer;
    }
  };
  const dialog = new ClearMemoryDialog(host, {
    clearScene: id => calls.push(["scene", id]),
    clearMemory: () => calls.push(["all"]),
    hasMemory: () => true
  });
  return { host, calls, dialogs, dialog };
}

test("forgetting needs an explicit choice, and cancelling is the default", async () => {
  for (const [answer, expected] of [
    ["scene", [["scene", "scene"]]],
    ["all", [["all"]]],
    ["cancel", []],
    [null, []]
  ]) {
    const f = fixture(answer);
    assert.equal(await f.dialog.ask(), expected.length > 0);
    assert.deepEqual(f.calls, expected);
    assert.deepEqual(
      f.dialogs[0].buttons.filter(b => b.default).map(b => b.action),
      ["cancel"]
    );
  }
});

test("the answer applies to the scene shown when asked", async () => {
  const f = fixture(() => {
    f.host.canvas.scene = { id: "next-scene" };
    return "scene";
  });
  await f.dialog.ask();
  assert.deepEqual(f.calls, [["scene", "scene"]]);
});

test("without a scene only all scenes can be forgotten", async () => {
  const f = fixture("scene");
  f.host.canvas.ready = false;
  assert.equal(await f.dialog.ask(), false);
  assert.deepEqual(
    f.dialogs[0].buttons.map(b => b.action),
    ["all", "cancel"]
  );
  assert.deepEqual(f.calls, []);
});

test("one dialog at a time; closing the module or a missing API forgets nothing", async () => {
  let release;
  const f = fixture(() => new Promise(resolve => (release = resolve)));
  const first = f.dialog.ask();
  assert.equal(await f.dialog.ask(), false);
  assert.equal(f.dialogs.length, 1);
  f.dialog.dispose();
  release("all");
  assert.equal(await first, false);
  assert.deepEqual(f.calls, []);
  const missing = fixture("all");
  delete missing.host.foundry.applications.api.DialogV2;
  await assert.rejects(missing.dialog.ask());
  assert.deepEqual(missing.calls, []);
});
