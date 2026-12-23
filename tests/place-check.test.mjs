import assert from "node:assert/strict";
import test from "node:test";
import { MemoryStore } from "../scripts/core/memory-store.js";
import { placePoints } from "../scripts/core/snapshot.js";
import { ObservationTracker } from "../scripts/observation-tracker.js";
import { registerSettings } from "../scripts/settings.js";
import { runtimeHost, token } from "./helpers/runtime.mjs";

function fixture() {
  const f = runtimeHost();
  const store = new MemoryStore();
  const tracker = new ObservationTracker(f.host, store);
  registerSettings(f.host.game.settings, () => tracker.schedule());
  const enemy = token(f.host);
  const update = () => {
    tracker.schedule();
    f.frame();
  };
  const lose = () => {
    enemy.visual = enemy.visible = false;
  };
  const place = () => store.get("enemy")?.place;
  return { ...f, store, tracker, enemy, update, lose, place };
}

test("a place is empty only after leaving view and being seen again", () => {
  const f = fixture();
  f.update();
  f.host.placeInView = () => true;
  f.lose();
  f.update();
  // The enemy vanished in plain sight: that alone does not mean the place was searched.
  assert.equal(f.place(), "initial");
  f.host.placeInView = () => false;
  f.update();
  assert.equal(f.place(), "unseen");
  const { snapshot } = f.store.get("enemy");
  f.host.placeInView = () => true;
  f.update();
  assert.equal(f.place(), "empty");
  assert.equal(f.store.get("enemy").snapshot, snapshot);
  f.host.placeInView = () => false;
  f.update();
  assert.equal(f.place(), "empty");
  f.enemy.visual = f.enemy.visible = true;
  f.update();
  assert.equal(f.store.get("enemy").state, "observed");
  assert.equal(f.place(), "initial");
  f.tracker.suspend();
});

test("a partly visible place stays unchecked", () => {
  const f = fixture();
  f.update();
  f.lose();
  f.host.placeInView = point => point.x < 90;
  f.update();
  f.update();
  assert.equal(f.place(), "unseen");
  f.host.placeInView = () => true;
  f.source.isBlinded = true;
  f.update();
  assert.equal(f.place(), "unseen");
  f.tracker.suspend();
});

test("an unseen enemy cannot influence the answer, wherever it stands", () => {
  const answers = [];
  for (const move of [
    () => {},
    enemy => {
      enemy.position.x = 1500;
      enemy.mesh.position.x = 1550;
    },
    enemy => (enemy.document.elevation = 40)
  ]) {
    const f = fixture();
    f.update();
    f.lose();
    f.update();
    move(f.enemy);
    const tested = [];
    f.host.placeInView = point => {
      tested.push({ ...point });
      return true;
    };
    f.update();
    answers.push([f.place(), tested]);
    f.tracker.suspend();
  }
  assert.equal(answers[0][0], "empty");
  assert.deepEqual(answers[1], answers[0]);
  assert.deepEqual(answers[2], answers[0]);
});

test("invisible, hidden and deleted enemies give the same answer as an absent one", () => {
  const labels = new Set();
  for (const vanish of [
    () => {},
    f => (f.enemy.document.hidden = true),
    f => {
      f.enemy.destroyed = true;
      f.tracker.deleted(f.enemy.document);
    }
  ]) {
    const f = fixture();
    f.host.canvas.scene.getFlag = (_namespace, key) =>
      key === "memoryMode" ? "long" : undefined;
    f.update();
    f.lose();
    f.update();
    vanish(f);
    f.host.placeInView = () => true;
    f.update();
    assert.equal(f.place(), "empty");
    labels.add(f.tracker.renderer.label(f.store.get("enemy")));
    f.tracker.suspend();
  }
  assert.equal(labels.size, 1);
});

test("the place is tested at the height where the token itself was tested", () => {
  const f = fixture();
  const native = f.enemy.document.getVisibilityTestPoints;
  f.enemy.document.getVisibilityTestPoints = function (position) {
    return native
      .call(this, position)
      .map(point => ({ ...point, elevation: point.elevation + 2.5 }));
  };
  f.update();
  f.lose();
  const heights = new Set();
  f.host.placeInView = point => {
    heights.add(point.elevation);
    return true;
  };
  f.update();
  assert.deepEqual([...heights], [2.5]);
  f.tracker.suspend();
});

test("two own tokens can see a place together, but not from outside the scene", () => {
  const f = fixture();
  const ally = token(f.host, "ally");
  ally.document.disposition = 1;
  ally.actor = { testUserPermission: () => true };
  ally.document.detectionModes = { basicSight: { enabled: true } };
  const source = { active: true, object: ally, x: 100, y: 100 };
  f.host.canvas.effects.visionSources.set("ally-source", source);
  const { basicSight } = f.host.CONFIG.Canvas.detectionModes;
  const { testVisibility } = basicSight;
  basicSight.testVisibility = (viewer, mode, config) =>
    config.object
      ? testVisibility(viewer, mode, config)
      : f.half === true &&
        config.tests[0].point.x > 70 === (viewer.object === ally);
  f.update();
  f.lose();
  f.update();
  assert.equal(f.place(), "unseen");
  f.half = true;
  source.x = -500;
  f.update();
  assert.equal(f.place(), "unseen");
  source.x = 100;
  f.update();
  assert.equal(f.place(), "empty");
  f.tracker.suspend();
});

test("an empty place dims the picture but not its caption, and explains itself", () => {
  const f = fixture();
  f.update();
  f.lose();
  f.update();
  const marker = () => f.tracker.renderer.markers.get("enemy");
  const [[art, alpha]] = marker().art;
  const { container } = marker();
  assert.equal(art.alpha, alpha);
  f.host.placeInView = () => true;
  f.update();
  assert.equal(marker().container, container);
  assert.ok(art.alpha < alpha && art.alpha > 0);
  assert.equal(marker().caption.alpha ?? 1, 1);
  const label = f.tracker.renderer.label(f.store.get("enemy"));
  assert.match(label, /RAT\.PlaceEmpty|Nobody/);
  assert.ok(marker().captionText.includes(label));
  // Rebuilding for a new appearance keeps the dimming.
  f.tracker.renderer.rebuild();
  f.update();
  assert.ok(marker().art[0][0].alpha < marker().art[0][1]);
  f.tracker.suspend();
});

test("round age stays next to the empty-place text", () => {
  const f = fixture();
  f.host.game.combat = {
    id: "fight",
    started: true,
    scene: null,
    round: 1,
    turn: 0
  };
  f.update();
  f.lose();
  f.update();
  f.host.game.combat.round = 2;
  f.host.placeInView = () => true;
  f.update();
  const label = f.tracker.renderer.label(f.store.get("enemy"));
  assert.match(label, / · /);
  assert.match(label, /1$/);
  f.tracker.suspend();
});

test("a detection mode that needs a target disables the hint, not memory", () => {
  const f = fixture();
  f.update();
  f.lose();
  f.host.placeInView = () => {
    throw new TypeError("target required");
  };
  f.update();
  assert.equal(f.tracker.failed, false);
  assert.equal(f.place(), "initial");
  assert.equal(f.tracker.renderer.markers.size, 1);
  f.tracker.suspend();
});

test("place checks survive reload; older checkpoints without elevation are never checked", () => {
  const context = {
    sceneId: "scene",
    userId: "player",
    levelId: "floor",
    sourceIds: ["player"],
    mode: "player",
    permissionKey: "p"
  };
  const f = fixture();
  f.update();
  f.lose();
  f.update();
  f.store.checkPlace("enemy", true);
  const saved = f.store.checkpoint();
  const restore = change => {
    const store = new MemoryStore();
    store.setContext(context);
    const copy = structuredClone({ ...saved, contextKey: store.contextKey });
    change(copy.records[0]);
    store.restore(copy, 0);
    return store.get("enemy");
  };
  assert.equal(restore(() => {}).place, "empty");
  assert.equal(restore(record => (record.place = "gone")).place, "initial");
  const old = restore(record => {
    delete record.place;
    delete record.snapshot.elevation;
  });
  assert.equal(old.place, "initial");
  assert.deepEqual(placePoints(old.snapshot), []);
  f.tracker.suspend();
});
