import assert from "node:assert/strict";
import test from "node:test";
import { MemoryStore } from "../scripts/core/memory-store.js";
import { ObservationTracker } from "../scripts/observation-tracker.js";
import { LocalMemoryCache } from "../scripts/local-memory-cache.js";
import { registerSettings } from "../scripts/settings.js";
import { runtimeHost, token } from "./helpers/runtime.mjs";

const context = {
  sceneId: "scene",
  userId: "player",
  levelId: "floor",
  sourceIds: ["hero"],
  mode: "basic",
  permissionKey: "owner"
};
const visual = {
  x: 20,
  y: 30,
  width: 100,
  height: 100,
  rotation: 0,
  scaleX: 1,
  scaleY: 1,
  levelId: "floor",
  texture: "seen.webp",
  name: "Observed name"
};
const png =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==";
function storage() {
  const values = new Map();
  return {
    values,
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key)
  };
}
function boot(localStorage) {
  const f = runtimeHost();
  f.host.game.world = { id: "world" };
  f.host.localStorage = localStorage;
  f.host.canvas.app.renderer.extract = {
    canvas: () => ({ toDataURL: () => png })
  };
  const store = new MemoryStore();
  const tracker = new ObservationTracker(f.host, store);
  tracker.renderer.decodeImage = async () =>
    f.host.canvas.app.renderer.generateTexture();
  registerSettings(f.host.game.settings, () => tracker.schedule());
  const enemy = token(f.host);
  return {
    ...f,
    store,
    tracker,
    enemy,
    update() {
      tracker.schedule();
      f.frame();
    }
  };
}

test("long memory survives scene departures and reloads only on the original scene", async () => {
  const data = storage();
  const a = boot(data);
  a.host.canvas.scene.getFlag = (_namespace, key) =>
    key === "memoryMode" ? "long" : undefined;
  a.update();
  a.enemy.visual = a.enemy.visible = false;
  a.update();
  a.tracker.suspend();
  assert.equal(a.store.size, 0);
  assert.equal(data.values.size, 1);
  // Another scene cannot receive the old scene's positions.
  const b = boot(data);
  b.host.canvas.scene.id = "another-scene";
  b.host.canvas.scene.getFlag = a.host.canvas.scene.getFlag;
  b.enemy.visual = b.enemy.visible = false;
  b.update();
  assert.equal(b.store.size, 0);
  b.tracker.suspend();
  const c = boot(data);
  c.host.canvas.scene.getFlag = a.host.canvas.scene.getFlag;
  c.enemy.visual = c.enemy.visible = false;
  c.enemy.position.x = 1500;
  c.update();
  await Promise.resolve();
  assert.equal(c.store.get("enemy").snapshot.x, 20);
  c.tracker.clearMemory();
  c.tracker.suspend();
  const d = boot(data);
  d.host.canvas.scene.getFlag = a.host.canvas.scene.getFlag;
  d.enemy.visual = d.enemy.visible = false;
  d.update();
  assert.equal(d.store.size, 0);
  d.tracker.suspend();
});

test("long memory follows the player from one vision source to another", () => {
  const f = boot(storage());
  f.host.canvas.scene.getFlag = (_namespace, key) =>
    key === "memoryMode" ? "long" : undefined;
  f.update();
  f.enemy.visual = f.enemy.visible = false;
  f.update();
  const sources = f.host.canvas.effects.visionSources;
  const original = [...sources.entries()];
  sources.clear();
  sources.set("other-observer", original[0][1]);
  f.update();
  assert.equal(f.store.get("enemy").snapshot.x, 20);
  sources.clear();
  for (const [key, source] of original) sources.set(key, source);
  f.update();
  assert.equal(f.store.get("enemy").snapshot.x, 20);
  f.tracker.suspend();
});

const LONG = (_namespace, key) => (key === "memoryMode" ? "long" : undefined);
/** The context key written by 0.3.2 and earlier. */
const legacyKey = (source, { scene = "scene", role = 1, isGM = false } = {}) =>
  JSON.stringify([
    scene,
    "player",
    "floor",
    [source],
    JSON.stringify([[source, "basic"]]),
    JSON.stringify([role, isGM, [[source, true]]])
  ]);
function legacyEntry(contextKey, savedAt, records) {
  const store = new MemoryStore({ policy: { retainUntilRediscovered: true } });
  store.setContext(context);
  for (const [id, x] of Object.entries(records)) {
    store.observe(id, { ...visual, x });
    store.loseSight(id);
  }
  const state = { ...store.checkpoint(), contextKey };
  for (const record of state.records) {
    delete record.place;
    delete record.snapshot.elevation;
  }
  return { savedAt, state, images: { enemy: png } };
}

test("long memory of older versions is joined across sources once and cannot return after forgetting", () => {
  const data = storage();
  const f = boot(data);
  f.host.canvas.scene.getFlag = LONG;
  const key = `${f.tracker.cache.key()}:retained`;
  const now = Date.now();
  const foreign = [
    legacyKey("hero", { scene: "other-scene" }),
    legacyKey("hero", { role: 3 }),
    legacyKey("hero", { isGM: true })
  ];
  data.setItem(
    key,
    JSON.stringify({
      version: 1,
      entries: Object.fromEntries([
        [
          legacyKey("hero"),
          legacyEntry(legacyKey("hero"), now - 9000, { enemy: 300, orc: 400 })
        ],
        [
          legacyKey("pet"),
          legacyEntry(legacyKey("pet"), now - 1000, { enemy: 500 })
        ],
        ...foreign.map(name => [name, legacyEntry(name, now, { spy: 700 })])
      ])
    })
  );
  f.enemy.visual = f.enemy.visible = false;
  f.update();
  assert.deepEqual(
    f.store
      .remembered()
      .map(record => [record.tokenId, record.snapshot.x, record.place])
      .sort(),
    [
      ["enemy", 500, "initial"],
      ["orc", 400, "initial"]
    ]
  );
  const entries = () => Object.keys(f.tracker.cache.retainedEntries()).sort();
  assert.deepEqual(entries(), [f.tracker.context, ...foreign].sort());
  f.tracker.forget("enemy");
  f.tracker.forget("orc");
  assert.deepEqual(entries(), [...foreign].sort());
  f.tracker.reset();
  f.frame();
  assert.equal(f.store.size, 0);
  f.tracker.suspend();
});

test("corrupt older checkpoints are dropped without stopping memory", () => {
  const data = storage();
  const f = boot(data);
  f.host.canvas.scene.getFlag = LONG;
  data.setItem(
    `${f.tracker.cache.key()}:retained`,
    JSON.stringify({
      version: 1,
      entries: { [legacyKey("hero")]: { savedAt: "?", state: null } }
    })
  );
  f.update();
  assert.equal(f.tracker.failed, false);
  assert.equal(f.store.get("enemy").state, "observed");
  f.tracker.suspend();
});

test("one damaged older record neither blocks the others nor newer long memory", () => {
  for (const damage of [
    records => records.unshift(null),
    records => records.push({ ...records[0], ageMs: NaN, seenAgeMs: NaN }),
    records => records.push({ ...records[0], tokenId: 7 }),
    records => records.push({ ...records[0], seenAgeMs: 0, snapshot: null })
  ]) {
    const data = storage();
    const a = boot(data);
    a.host.canvas.scene.getFlag = LONG;
    const old = legacyEntry(legacyKey("hero"), Date.now() - 9000, { orc: 400 });
    damage(old.state.records);
    old.state.roundHighWater = "broken";
    data.setItem(
      `${a.tracker.cache.key()}:retained`,
      JSON.stringify({ version: 1, entries: { [legacyKey("hero")]: old } })
    );
    a.update();
    a.enemy.visual = a.enemy.visible = false;
    a.update();
    a.tracker.suspend();
    const b = boot(data);
    b.host.canvas.scene.getFlag = LONG;
    b.enemy.visual = b.enemy.visible = false;
    b.update();
    assert.deepEqual(
      b.store
        .remembered()
        .map(record => record.tokenId)
        .sort(),
      ["enemy", "orc"]
    );
    b.tracker.suspend();
  }
});

test("a failed join of older memory drops only the older entries", () => {
  const data = storage();
  const f = boot(data);
  f.store.setContext(context);
  const cache = f.tracker.cache;
  const current = JSON.stringify([
    "scene",
    "player",
    "floor",
    ["player"],
    "player",
    "[1,false]"
  ]);
  const entry = legacyEntry(current, Date.now() - 10, { orc: 400 });
  data.setItem(
    `${cache.key()}:retained`,
    JSON.stringify({
      version: 1,
      entries: { [current]: entry, [legacyKey("hero")]: entry }
    })
  );
  cache.migrateRetained = () => {
    throw new Error("unexpected data");
  };
  assert.equal(cache.readRetained(current).state.records.length, 1);
  assert.deepEqual(Object.keys(cache.retainedEntries()), [current]);
});

/** A player with a second token that supplies vision under Foundry's own source ID format. */
function bootWithAlly(data, { long = true, allowed = true } = {}) {
  const f = boot(data);
  if (long) f.host.canvas.scene.getFlag = LONG;
  const ally = token(f.host, "ally");
  ally.document.disposition = 1;
  ally.allowed = allowed;
  ally.actor = { testUserPermission: () => ally.allowed };
  ally.document.detectionModes = {};
  const sources = f.host.canvas.effects.visionSources;
  if (allowed)
    sources.set("Token.ally", { active: true, object: ally, x: 100, y: 100 });
  return { ...f, ally };
}

test("permission lost while the player was away still forgets what the token showed", () => {
  for (const long of [true, false]) {
    const data = storage();
    const a = bootWithAlly(data, { long });
    a.update();
    a.enemy.visual = a.enemy.visible = false;
    a.update();
    a.tracker.checkpoint(true);
    // Unchanged permission: the reload keeps it, even with only the first token selected.
    const b = bootWithAlly(data, { long });
    b.host.canvas.effects.visionSources.delete("Token.ally");
    b.enemy.visual = b.enemy.visible = false;
    b.update();
    assert.equal(b.store.remembered().length, 1);
    b.tracker.checkpoint(true);
    // The ally was not a source in the last session, but its sightings are still in there.
    const c = bootWithAlly(data, { long, allowed: false });
    c.enemy.visual = c.enemy.visible = false;
    c.update();
    assert.equal(c.store.size, 0);
    assert.equal(data.values.size, 0);
    c.tracker.suspend();
  }
});

test("permission lost while viewing another scene is applied on return", () => {
  const data = storage();
  const f = bootWithAlly(data);
  f.update();
  f.enemy.visual = f.enemy.visible = false;
  f.update();
  f.tracker.suspend();
  f.ally.allowed = false;
  f.host.canvas.effects.visionSources.delete("Token.ally");
  f.update();
  assert.equal(f.store.size, 0);
  assert.equal(f.tracker.cache.hasRetained(), false);
  f.tracker.suspend();
});

test("older memory of a token the player may no longer observe is dropped, not joined", () => {
  const data = storage();
  const f = bootWithAlly(data, { allowed: false });
  const now = Date.now();
  const names = [legacyKey("Token.hero"), legacyKey("Token.ally")];
  data.setItem(
    `${f.tracker.cache.key()}:retained`,
    JSON.stringify({
      version: 1,
      entries: {
        [names[0]]: legacyEntry(names[0], now - 5000, { orc: 400 }),
        [names[1]]: legacyEntry(names[1], now - 1000, { spy: 700 })
      }
    })
  );
  f.enemy.visual = f.enemy.visible = false;
  f.update();
  assert.deepEqual(
    f.store.remembered().map(record => record.tokenId),
    ["orc"]
  );
  f.tracker.suspend();
});

test("losing the only own token's permission also removes its saved long memory", () => {
  const data = storage();
  const f = boot(data);
  f.host.canvas.scene.getFlag = LONG;
  f.update();
  f.enemy.visual = f.enemy.visible = false;
  f.update();
  assert.equal(f.tracker.cache.hasRetained(), true);
  f.observer.allowed = false;
  f.update();
  assert.equal(f.store.size, 0);
  assert.equal(f.tracker.cache.hasRetained(), false);
  f.tracker.suspend();
});

test("forgetting one scene keeps long memory of the others", () => {
  const data = storage();
  const visit = (scene, level = "floor") => {
    const f = boot(data);
    f.host.canvas.scene.id = scene;
    f.host.canvas.level.id = level;
    f.host.canvas.scene.getFlag = LONG;
    for (const { document } of [f.enemy, f.observer]) {
      document.parent = { id: scene };
      document.level = level;
    }
    f.update();
    f.enemy.visual = f.enemy.visible = false;
    f.update();
    return f;
  };
  visit("cave").tracker.suspend();
  visit("tower", "upper").tracker.suspend();
  const f = visit("tower");
  const scenes = () =>
    Object.keys(f.tracker.cache.retainedEntries())
      .map(key => JSON.parse(key).slice(0, 3).join())
      .sort();
  assert.deepEqual(scenes(), [
    "cave,player,floor",
    "tower,player,floor",
    "tower,player,upper"
  ]);
  f.tracker.clearScene("tower");
  assert.equal(f.store.size, 0);
  assert.equal(f.tracker.renderer.markers.size, 0);
  assert.deepEqual(scenes(), ["cave,player,floor"]);
  assert.equal(f.tracker.hasMemory(), true);
  f.tracker.clearMemory();
  assert.equal(f.tracker.hasMemory(), false);
  f.tracker.suspend();
});

test("long memory migrates the previous single-context local checkpoint on reload", () => {
  const data = storage();
  const a = boot(data);
  a.update();
  a.enemy.visual = a.enemy.visible = false;
  a.update();
  assert.ok(data.getItem(a.tracker.cache.key()));
  const b = boot(data);
  b.host.canvas.scene.getFlag = (_namespace, key) =>
    key === "memoryMode" ? "long" : undefined;
  b.enemy.visual = b.enemy.visible = false;
  b.update();
  assert.equal(b.store.get("enemy").snapshot.x, 20);
  assert.equal(data.getItem(b.tracker.cache.key()), null);
  assert.ok(data.getItem(`${b.tracker.cache.key()}:retained`));
  b.tracker.suspend();
});

test("disabled scene mode clears active memory and cannot collect new observations", () => {
  const f = boot(storage());
  f.update();
  f.enemy.visual = f.enemy.visible = false;
  f.update();
  assert.equal(f.store.size, 1);
  f.host.canvas.scene.getFlag = (_namespace, key) =>
    key === "memoryMode" ? "disabled" : undefined;
  f.update();
  assert.equal(f.store.size, 0);
  f.enemy.visual = f.enemy.visible = true;
  f.update();
  assert.equal(f.store.size, 0);
  f.tracker.suspend();
});

test("retained cache bounds contexts and a failed write cannot resurrect forgotten positions", () => {
  const data = storage();
  const f = boot(data);
  const cache = f.tracker.cache;
  for (let index = 0; index < 15; index++) {
    f.store.setContext({ ...context, sceneId: `scene-${index}` });
    f.store.observe("enemy", visual);
    cache.saveRetained(f.store, f.tracker.renderer);
  }
  assert.equal(Object.keys(cache.retainedEntries()).length, 12);
  data.setItem = () => {
    throw new Error("quota");
  };
  f.store.forget("enemy");
  cache.saveRetained(f.store, f.tracker.renderer);
  assert.equal(data.values.size, 0);
  assert.equal(f.warnings.length, 1);
});

test("retained checkpoints throttle frame writes but force departures, and tolerate missing cached images", () => {
  const data = storage();
  const f = boot(data);
  f.store.setContext(context);
  f.store.observe("enemy", visual);
  let time = 1000;
  const cache = new LocalMemoryCache(f.host, () => time);
  let writes = 0;
  let checkpoints = 0;
  const checkpoint = f.store.checkpoint.bind(f.store);
  f.store.checkpoint = () => {
    checkpoints++;
    return checkpoint();
  };
  const save = data.setItem;
  data.setItem = (key, value) => {
    writes++;
    save(key, value);
  };
  cache.saveRetained(f.store, f.tracker.renderer, false);
  f.store.loseSight("enemy");
  cache.saveRetained(f.store, f.tracker.renderer, false);
  assert.equal(writes, 1);
  assert.equal(checkpoints, 1);
  cache.saveRetained(f.store, f.tracker.renderer, true);
  assert.equal(writes, 2);
  time += 500;
  cache.saveRetained(f.store, f.tracker.renderer, false);
  assert.equal(writes, 3);
  assert.equal(checkpoints, 3);
  const key = `${cache.key()}:retained`;
  const saved = JSON.parse(data.getItem(key));
  const contextKey = f.store.checkpoint().contextKey;
  delete saved.entries[contextKey].images;
  data.setItem(key, JSON.stringify(saved));
  assert.deepEqual(cache.readRetained(contextKey).images, {});
  saved.entries[contextKey].state.contextKey = "different";
  data.setItem(key, JSON.stringify(saved));
  assert.equal(cache.readRetained(contextKey), null);
});

test("denied localStorage leaves long-memory observation and markers active for the session", () => {
  const f = boot(storage());
  Object.defineProperty(f.host, "localStorage", {
    get() {
      throw new DOMException("Storage disabled", "SecurityError");
    }
  });
  f.host.canvas.scene.getFlag = (_namespace, key) =>
    key === "memoryMode" ? "long" : undefined;
  f.update();
  f.enemy.visible = f.enemy.visual = false;
  f.update();
  f.tracker.checkpoint(true);
  assert.equal(f.tracker.failed, false);
  assert.equal(f.tracker.renderer.markers.size, 1);
  assert.deepEqual(f.warnings, ["RAT.CacheUnavailable"]);
  f.tracker.suspend();
});

test("long-memory reload retains a marker ahead of more recent visible observations", () => {
  const data = storage();
  const mode = (_namespace, key) => (key === "memoryMode" ? "long" : undefined);
  const a = boot(data);
  a.host.canvas.scene.getFlag = mode;
  a.update();
  a.enemy.visual = a.enemy.visible = false;
  a.update();
  const b = boot(data);
  for (let index = 0; index < 100; index++) {
    token(a.host, `visible-${index}`);
    token(b.host, `visible-${index}`);
  }
  a.update();
  a.tracker.checkpoint(true);
  b.host.canvas.scene.getFlag = mode;
  b.enemy.visual = b.enemy.visible = false;
  b.update();
  assert.deepEqual(
    b.store.remembered().map(record => record.tokenId),
    ["enemy"]
  );
  assert.equal(b.store.size, 101);
  a.tracker.suspend();
  b.tracker.suspend();
});

test("reload preserves frozen footprint heading, accepts old checkpoints and rejects corrupt angles", () => {
  const old = new MemoryStore();
  old.setContext(context);
  old.observe("enemy", visual);
  old.observe("enemy", {
    ...visual,
    x: 40,
    centerOffsetX: 35,
    centerOffsetY: 60
  });
  old.loseSight("enemy");
  const saved = old.checkpoint();
  const fresh = new MemoryStore();
  fresh.setContext(context);
  fresh.restore(saved, 0);
  assert.equal(fresh.get("enemy").snapshot.movementAngle, 90);
  assert.equal(fresh.get("enemy").snapshot.centerOffsetX, 35);
  assert.equal(fresh.get("enemy").snapshot.centerOffsetY, 60);
  fresh.observe("enemy", { ...visual, x: 1000, y: 1000 });
  assert.equal(fresh.get("enemy").snapshot.movementAngle, 0);
  for (const movementAngle of [NaN, Infinity, "90"]) {
    const corrupt = structuredClone(saved);
    corrupt.records[0].snapshot.movementAngle = movementAngle;
    const rejected = new MemoryStore();
    rejected.setContext(context);
    rejected.restore(corrupt, 0);
    assert.equal(rejected.size, 0);
  }
  delete saved.records[0].snapshot.movementAngle;
  delete saved.records[0].snapshot.centerOffsetX;
  delete saved.records[0].snapshot.centerOffsetY;
  const legacy = new MemoryStore();
  legacy.setContext(context);
  legacy.restore(saved, 0);
  assert.equal(legacy.get("enemy").snapshot.movementAngle, 0);
  assert.equal(legacy.get("enemy").snapshot.centerOffsetX, 50);
  assert.equal(legacy.get("enemy").snapshot.centerOffsetY, 50);
});

test("overland checkpoints survive F5 across combat changes without relaxing the normal scene rules", () => {
  const old = new MemoryStore({ policy: { retainUntilRediscovered: true } });
  old.setContext(context);
  old.setCombat({ id: "old-fight", round: 7, turn: 0 });
  old.observe("enemy", visual);
  old.loseSight("enemy");
  old.setCombat(null);
  const saved = old.checkpoint();
  const fresh = new MemoryStore({ policy: { retainUntilRediscovered: true } });
  fresh.setContext(context);
  fresh.setCombat({ id: "new-fight", round: 1, turn: 0 });
  fresh.restore(saved, 7 * 24 * 60 * 60 * 1000);
  assert.equal(fresh.remembered().length, 1);
  assert.equal(fresh.get("enemy").snapshot.combat.id, "old-fight");
  assert.equal(fresh.roundsSinceLoss(fresh.get("enemy")), null);
  const regular = new MemoryStore();
  regular.setContext(context);
  regular.setCombat({ id: "new-fight", round: 1, turn: 0 });
  regular.restore(saved, 0);
  assert.equal(regular.size, 0);
  const other = new MemoryStore({ policy: { retainUntilRediscovered: true } });
  other.setContext({ ...context, sceneId: "other-scene" });
  other.restore(saved, 0);
  assert.equal(other.size, 0);
});

test("checkpoint preserves remaining real-time lifetime across a reset monotonic clock", () => {
  let time = 100000;
  const old = new MemoryStore({ now: () => time });
  old.setContext(context);
  old.observe("enemy", visual);
  time += 1000;
  old.loseSight("enemy");
  time += 1000;
  const saved = old.checkpoint();
  assert.equal(saved.records[0].ageMs, 1000);
  assert.equal(saved.records[0].seenAgeMs, 2000);
  assert.equal(saved.records[0].snapshot.texture, null);
  let freshTime = 0;
  const restored = new MemoryStore({ now: () => freshTime });
  restored.setContext(context);
  restored.restore(saved, 10000);
  assert.equal(restored.get("enemy").state, "remembered");
  assert.equal(restored.get("enemy").snapshot.x, 20);
  freshTime = 48999;
  assert.equal(restored.size, 1);
  freshTime = 49000;
  assert.equal(restored.get("enemy"), undefined);
});

test("checkpoint of an idle visible token starts with zero memory age but retains observation time", () => {
  let time = 0;
  const old = new MemoryStore({ now: () => time });
  old.setContext(context);
  old.observe("enemy", visual);
  time = 600000;
  const saved = old.checkpoint();
  assert.equal(saved.records[0].ageMs, 0);
  assert.equal(saved.records[0].seenAgeMs, 600000);
  const restored = new MemoryStore({ now: () => time });
  restored.setContext(context);
  restored.restore(saved, 1000);
  assert.equal(restored.get("enemy").state, "remembered");
  time += 58999;
  restored.loseSight("enemy");
  assert.ok(restored.get("enemy"));
  time += 1;
  assert.equal(restored.get("enemy"), undefined);
});

test("restore rejects other contexts/combat and skips corrupt entries without accepting unknown fields", () => {
  const old = new MemoryStore();
  old.setContext(context);
  old.observe("enemy", visual);
  const saved = old.checkpoint();
  const other = new MemoryStore();
  other.setContext({ ...context, userId: "other" });
  other.restore(saved, 0);
  assert.equal(other.size, 0);
  other.setContext(context);
  other.setCombat({ id: "new-combat", round: 1, turn: 0 });
  other.restore(saved, 0);
  assert.equal(other.size, 0);
  const same = new MemoryStore();
  same.setContext(context);
  saved.records.unshift({
    ...saved.records[0],
    tokenId: "corrupt",
    snapshot: { ...visual, x: NaN }
  });
  saved.records[1].snapshot.actor = { hiddenHealth: 1 };
  same.restore(saved, 0);
  assert.equal(same.get("corrupt"), undefined);
  assert.equal(same.get("enemy").snapshot.actor, undefined);
  assert.equal(same.get("enemy").snapshot.name, "Observed name");
});

test("combat round high-water survives reload and cannot extend memory after rewind", () => {
  const old = new MemoryStore();
  old.setContext(context);
  old.setCombat({ id: "fight", round: 8, turn: 0 });
  old.setCombat({ id: "fight", round: 3, turn: 0 });
  old.observe("enemy", visual);
  const saved = old.checkpoint();
  const fresh = new MemoryStore();
  fresh.setContext(context);
  fresh.setCombat({ id: "fight", round: 3, turn: 0 });
  fresh.restore(saved, 20000);
  fresh.setCombat({ id: "fight", round: 9, turn: 0 });
  assert.equal(fresh.get("enemy").snapshot.combat.round, 3);
  fresh.setCombat({ id: "fight", round: 10, turn: 0 });
  assert.equal(fresh.size, 0);
});

test("F5 restores frozen position/name/pixels without reading a hidden token, and forget cannot resurrect it", async () => {
  const data = storage();
  const a = boot(data);
  a.enemy.nameplate.visible = true;
  a.update();
  a.enemy.visible = a.enemy.visual = false;
  a.update();
  a.tracker.checkpoint(true); // beforeunload; old page is discarded without scene teardown.
  assert.equal(data.values.size, 1);
  const b = boot(data);
  b.enemy.position.x = 1500;
  b.enemy.visible = b.enemy.visual = false;
  Object.defineProperty(b.enemy, "texture", {
    get() {
      throw new Error("Hidden texture read");
    }
  });
  b.update();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(b.tracker.failed, false);
  assert.equal(b.store.get("enemy").snapshot.x, 20);
  assert.equal(b.store.get("enemy").snapshot.name, "Known enemy");
  assert.equal(b.tracker.renderer.savedImage("enemy"), png);
  const marker = b.tracker.renderer.markers.get("enemy");
  assert.equal(marker.container.position.x, 20);
  assert.ok(
    marker.container.children.some(child => child.name === "rat-ghost-image")
  );
  b.tracker.forget("enemy");
  assert.equal(data.values.size, 0);
  const c = boot(data);
  c.enemy.visible = c.enemy.visual = false;
  c.update();
  assert.equal(c.store.size, 0);
  a.tracker.suspend();
  b.tracker.suspend();
  c.tracker.suspend();
});

test("combat-only reload outside combat discards the previous combat checkpoint", async () => {
  const data = storage();
  const a = boot(data);
  a.host.game.combat = {
    id: "fight",
    started: true,
    scene: null,
    round: 1,
    turn: 0
  };
  a.update();
  a.enemy.visible = a.enemy.visual = false;
  a.update();
  assert.equal(data.values.size, 1);
  const b = boot(data);
  await b.host.game.settings.set("probably-just-a-rat", "combatOnly", true);
  b.enemy.visible = b.enemy.visual = false;
  b.update();
  assert.equal(b.store.size, 0);
  assert.equal(b.tracker.renderer.markers.size, 0);
  assert.equal(data.values.size, 0);
  a.tracker.suspend();
  b.tracker.suspend();
});

test("late cached image decode cannot recreate a marker after context invalidation", async () => {
  const data = storage();
  const a = boot(data);
  a.update();
  a.enemy.visible = a.enemy.visual = false;
  a.update();
  const b = boot(data);
  let finish;
  b.tracker.renderer.decodeImage = () =>
    new Promise(resolve => {
      finish = resolve;
    });
  b.enemy.visible = b.enemy.visual = false;
  b.update();
  b.tracker.suspend();
  const decoded = b.host.canvas.app.renderer.generateTexture();
  finish(decoded);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(decoded.destroyed, true);
  assert.equal(b.tracker.renderer.markers.size, 0);
  assert.equal(data.values.size, 0);
  a.tracker.suspend();
});

test("quota/corrupt storage and clock rollback do not disable live tracking", () => {
  const data = storage();
  const f = boot(data);
  data.setItem = () => {
    throw new Error("quota");
  };
  f.update();
  f.tracker.checkpoint(true);
  f.tracker.checkpoint(true);
  assert.equal(f.tracker.failed, false);
  assert.equal(f.warnings.length, 1);
  data.setItem = (key, value) => data.values.set(key, value);
  const cache = new LocalMemoryCache(f.host, () => 1000);
  data.setItem(cache.key(), "{bad-json");
  assert.equal(cache.read("context"), null);
  data.setItem(
    cache.key(),
    JSON.stringify({
      version: 1,
      savedAt: 2000,
      state: { contextKey: "context" }
    })
  );
  assert.equal(cache.read("context"), null);
  assert.equal(data.values.size, 0);
  f.tracker.suspend();
});

test("saved PNG decode owns independent textures and cannot load document/network image URLs", async () => {
  const f = boot(storage());
  const sources = [];
  f.host.document.createElement = tag => {
    assert.equal(tag, "img");
    return {
      naturalWidth: 1,
      naturalHeight: 1,
      decode: async () => {},
      set src(value) {
        sources.push(value);
      }
    };
  };
  f.host.PIXI.BaseTexture = class {
    constructor(source) {
      this.source = source;
    }
  };
  f.host.PIXI.Texture = class {
    constructor(baseTexture) {
      this.baseTexture = baseTexture;
    }
  };
  // Use the implementation rather than the async fixture decoder.
  const { MarkerRenderer } =
    await import("../scripts/foundry/marker-renderer.js");
  const renderer = new MarkerRenderer(f.host);
  const a = await renderer.decodeImage(png);
  const b = await renderer.decodeImage(png);
  assert.notEqual(a.baseTexture, b.baseTexture);
  assert.deepEqual(sources, [png, png]);
  assert.equal(
    await renderer.decodeImage("https://example.invalid/hidden.webp"),
    null
  );
  assert.equal(sources.length, 2);
});

test("a failed checkpoint update invalidates old data instead of resurrecting a forgotten ghost", () => {
  const data = storage();
  const a = boot(data);
  const second = token(a.host, "second");
  a.update();
  a.enemy.visible = a.enemy.visual = second.visible = second.visual = false;
  a.update();
  assert.equal(data.values.size, 1);
  data.setItem = () => {
    throw new Error("quota");
  };
  a.tracker.forget("enemy");
  assert.equal(a.store.remembered().length, 1);
  assert.equal(a.tracker.renderer.markers.size, 1);
  assert.equal(data.values.size, 0);
  const b = boot(data);
  b.enemy.visible = b.enemy.visual = false;
  b.update();
  assert.equal(b.store.size, 0);
  assert.equal(a.warnings.length, 1);
  a.tracker.suspend();
  b.tracker.suspend();
});

test("multiple saved Plain ghosts restore independently when PNG decodes complete out of order", async () => {
  const data = storage();
  const a = boot(data);
  const second = token(a.host, "second");
  second.position.x = 300;
  second.mesh.position.x = 350;
  a.update();
  a.enemy.visible = a.enemy.visual = second.visible = second.visual = false;
  a.update();
  const b = boot(data);
  b.enemy.visible = b.enemy.visual = false;
  const pending = [];
  b.tracker.renderer.decodeImage = () =>
    new Promise(resolve => pending.push(resolve));
  b.update();
  assert.equal(b.tracker.renderer.markers.size, 2); // Geometry is available before PNG decoding.
  const firstTexture = b.host.canvas.app.renderer.generateTexture();
  const secondTexture = b.host.canvas.app.renderer.generateTexture();
  pending[1](secondTexture);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(b.tracker.renderer.markers.size, 2);
  pending[0](firstTexture);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(b.tracker.renderer.markers.size, 2);
  assert.deepEqual(
    [...b.tracker.renderer.markers.values()]
      .map(marker => marker.container.position.x)
      .sort((x, y) => x - y),
    [20, 300]
  );
  assert.equal(
    new Set(
      [...b.tracker.renderer.textures.values()].map(entry => entry.texture)
    ).size,
    2
  );
  const forgotten = b.tracker.renderer.textures.get("enemy").texture;
  const retained = b.tracker.renderer.textures.get("second").texture;
  b.tracker.forget("enemy");
  assert.equal(forgotten.destroyed, true);
  assert.equal(retained.destroyed, false);
  assert.equal(b.tracker.renderer.markers.size, 1);
  a.tracker.suspend();
  b.tracker.suspend();
});
