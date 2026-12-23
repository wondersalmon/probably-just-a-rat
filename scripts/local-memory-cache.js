import { MODULE_ID } from "./constants.js";
import { localize } from "./localization.js";
import { PLAYER_MODE, PLAYER_SOURCE_IDS } from "./core/context.js";
import { freezeSnapshot } from "./core/snapshot.js";

const MAX_SIZE = 2_000_000;
export const isSavedImage = (/** @type {unknown} */ value) =>
  typeof value === "string" &&
  value.length <= 360_000 &&
  /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(value);

/** @param {string} context @returns {any[]} */
function parseContext(context) {
  try {
    const parts = JSON.parse(context);
    return Array.isArray(parts) ? parts : [];
  } catch {
    return [];
  }
}

/** Up to 0.3.2 a player's key also listed the current vision sources, their modes and ownership.
 * Accept such a key only for the same scene, user, level and role.
 * @param {string} saved @param {string} context
 */
function isLegacyContext(saved, context) {
  const next = parseContext(context);
  if (next[3]?.[0] !== PLAYER_SOURCE_IDS[0] || next[4] !== PLAYER_MODE)
    return false;
  const old = parseContext(saved);
  if (old.length !== 6 || old[4] === PLAYER_MODE) return false;
  const permission = parseContext(old[5]);
  const [role, isGM] = parseContext(next[5]);
  return (
    [0, 1, 2].every(index => old[index] === next[index]) &&
    permission[0] === role &&
    permission[1] === isGM
  );
}

/** Tokens whose sight a checkpoint relies on. Older keys list them as "Token.<id>".
 * @param {string} context @param {any} entry @returns {string[]}
 */
function observerIds(context, entry) {
  const saved = Array.isArray(entry?.observers) ? entry.observers : [];
  const [, , , sources, mode] = parseContext(context);
  const legacy =
    mode !== PLAYER_MODE && Array.isArray(sources)
      ? sources.map(id => String(id).split(".").at(-1))
      : [];
  return [...saved, ...legacy].filter(id => typeof id === "string" && id);
}

/** @param {any} record */
function isSavedRecord(record) {
  try {
    // The same validation as on restore, which would otherwise reject the record too late.
    freezeSnapshot({ ...record.snapshot, texture: null }, 0, null);
  } catch {
    return false;
  }
  return (
    typeof record?.tokenId === "string" &&
    record.tokenId !== "" &&
    [record.ageMs, record.seenAgeMs].every(n => Number.isFinite(n) && n >= 0)
  );
}

/** One bounded local checkpoint per world/user. Never writes server Documents or shares observations. */
export class LocalMemoryCache {
  /** @param {import("../types/foundry.js").FoundryHost} host @param {() => number} [now]
   * @param {(tokenId: string) => boolean} [isRevoked] whether the player lost permission to observe a token
   */
  constructor(host, now = () => Date.now(), isRevoked = () => false) {
    this.host = host;
    this.now = now;
    this.isRevoked = (/** @type {string} */ id) => isRevoked(id);
  }
  /** Shared with the tracker; saved so that a later loss of permission still applies.
   * @type {Set<string>}
   */
  observers = new Set();
  lastWrite = -Infinity;
  lastRetainedAttempt = -Infinity;
  lastRetainedContext = "";
  warned = false;

  /** Retained scenes keep bounded checkpoints isolated by the complete memory context.
   * @param {string} context
   */
  readRetained(context) {
    try {
      this.migrateRetained(context);
    } catch {
      // Old data that cannot be joined must not keep blocking newer checkpoints.
      this.dropRetained(saved => isLegacyContext(saved, context));
    }
    try {
      const entry = this.retainedEntries()[context];
      const elapsedMs = this.now() - entry?.savedAt;
      if (
        !entry ||
        !Number.isFinite(entry.savedAt) ||
        !Number.isFinite(elapsedMs) ||
        elapsedMs < 0 ||
        entry.state?.contextKey !== context
      )
        return null;
      const observers = observerIds(context, entry);
      if (observers.some(this.isRevoked)) {
        this.removeRetained(context);
        return null;
      }
      return {
        observers,
        state: entry.state,
        images:
          entry.images && typeof entry.images === "object" ? entry.images : {},
        elapsedMs
      };
    } catch {
      return null;
    }
  }

  /** Join the per-source checkpoints of older versions once, keeping the latest sighting of each
   * token. The old entries are removed so that a forgotten position cannot come back from them.
   * @param {string} context
   */
  migrateRetained(context) {
    const key = this.key();
    const entries = this.retainedEntries();
    const legacy = Object.keys(entries).filter(saved =>
      isLegacyContext(saved, context)
    );
    if (!key || !legacy.length) return;
    const now = this.now();
    const sources = [...legacy, ...(entries[context] ? [context] : [])]
      .map(saved => ({
        ...entries[saved],
        observers: observerIds(saved, entries[saved])
      }))
      .filter(
        entry =>
          Number.isFinite(entry.savedAt) &&
          entry.savedAt <= now &&
          Array.isArray(entry.state?.records) &&
          !entry.observers.some(this.isRevoked)
      )
      .sort((a, b) => b.savedAt - a.savedAt);
    /** @type {Map<string, {record: any, image: string | undefined}>} */
    const latest = new Map();
    for (const { savedAt, state, images } of sources)
      for (const saved of state.records) {
        // One damaged record must neither stop the others nor displace a valid sighting.
        if (!isSavedRecord(saved)) continue;
        const elapsed = now - savedAt;
        const record = {
          ...saved,
          ageMs: saved.ageMs + elapsed,
          seenAgeMs: saved.seenAgeMs + elapsed
        };
        const known = latest.get(record.tokenId);
        if (!known || record.seenAgeMs < known.record.seenAgeMs)
          latest.set(record.tokenId, {
            record,
            image: images?.[record.tokenId]
          });
      }
    for (const saved of [...legacy, context]) delete entries[saved];
    if (latest.size) {
      const values = [...latest.values()]
        .sort((a, b) => a.record.seenAgeMs - b.record.seenAgeMs)
        .slice(0, 100);
      const { combat, roundHighWater } = sources[0].state;
      entries[context] = {
        savedAt: now,
        state: {
          contextKey: context,
          combat: combat ?? null,
          roundHighWater:
            Number.isInteger(roundHighWater) && roundHighWater >= 0
              ? roundHighWater
              : 0,
          records: values.map(value => value.record)
        },
        images: Object.fromEntries(
          values.flatMap(({ record, image }) =>
            image ? [[record.tokenId, image]] : []
          )
        ),
        observers: [...new Set(sources.flatMap(entry => entry.observers))]
      };
    }
    this.writeRetained(key, entries);
  }

  /** Keep the most recent scenes within the entry and size limits.
   * @param {string} key @param {Record<string, any>} entries
   */
  writeRetained(key, entries) {
    const storage = this.host.localStorage;
    const ordered = Object.entries(entries)
      .reverse()
      .sort((a, b) => b[1].savedAt - a[1].savedAt);
    const bounded = Object.fromEntries(ordered.slice(0, 12));
    let data = JSON.stringify({ version: 1, entries: bounded });
    while (data.length > MAX_SIZE && Object.keys(bounded).length > 1) {
      delete bounded[Object.keys(bounded).at(-1) ?? ""];
      data = JSON.stringify({ version: 1, entries: bounded });
    }
    if (data.length > MAX_SIZE)
      throw new Error("Retained checkpoint too large");
    if (Object.keys(bounded).length) storage?.setItem(`${key}:retained`, data);
    else storage?.removeItem(`${key}:retained`);
  }

  /** @returns {Record<string, {savedAt: number, state: import("../types/memory.js").MemoryCheckpoint, images: Record<string, string>, observers?: string[]}>} */
  retainedEntries(key = this.key(), storage = this.host.localStorage) {
    const raw = key && storage?.getItem(`${key}:retained`);
    if (!raw || raw.length > MAX_SIZE) return Object.create(null);
    const saved = JSON.parse(raw);
    return saved.version === 1 &&
      saved.entries &&
      typeof saved.entries === "object"
      ? saved.entries
      : Object.create(null);
  }

  /** @param {import("./core/memory-store.js").MemoryStore} store
   * @param {import("./foundry/marker-renderer.js").MarkerRenderer} renderer
   * @param {boolean} [force]
   */
  saveRetained(store, renderer, force = true) {
    const key = this.key();
    const context = store.contextKey;
    if (!key || !context) return;
    const now = this.now();
    if (
      !force &&
      context === this.lastRetainedContext &&
      now - this.lastRetainedAttempt < 500
    )
      return;
    this.lastRetainedAttempt = now;
    this.lastRetainedContext = context;
    try {
      const storage = this.host.localStorage;
      if (!storage) return;
      const state = store.checkpoint();
      const entries = this.retainedEntries(key, storage);
      delete entries[context];
      if (state.records.length) {
        /** @type {Record<string, string>} */
        const images = Object.create(null);
        let size = JSON.stringify(state).length;
        for (const record of state.records) {
          const image = renderer.savedImage(record.tokenId);
          if (image && size + image.length < MAX_SIZE - 2000) {
            images[record.tokenId] = image;
            size += image.length;
          }
        }
        entries[context] = {
          savedAt: now,
          state,
          images,
          observers: [...this.observers]
        };
      }
      this.writeRetained(key, entries);
    } catch {
      // Failed updates must not resurrect a manually forgotten position.
      this.clearRetained();
      this.warn();
    }
  }

  clearRetained() {
    try {
      const key = this.key();
      if (key) this.host.localStorage?.removeItem(`${key}:retained`);
    } catch {
      this.warn();
    }
  }

  /** @param {string} context */
  removeRetained(context) {
    this.dropRetained(saved => saved === context);
  }

  /** Removes every level and vision context of one scene. @param {string} sceneId */
  removeRetainedScene(sceneId) {
    this.dropRetained(saved => parseContext(saved)[0] === sceneId);
  }

  /** @param {(context: string) => boolean} matches */
  dropRetained(matches) {
    try {
      const key = this.key();
      if (!key) return;
      const entries = this.retainedEntries();
      for (const saved of Object.keys(entries))
        if (matches(saved)) delete entries[saved];
      this.writeRetained(key, entries);
    } catch {
      this.clearRetained();
    }
  }

  /** The entry is removed with its last checkpoint, so its presence is enough. */
  hasRetained() {
    try {
      const key = this.key();
      return Boolean(key && this.host.localStorage?.getItem(`${key}:retained`));
    } catch {
      return false;
    }
  }

  key() {
    const { world, user } = this.host.game;
    return world?.id && user?.id
      ? `${MODULE_ID}:memory:v1:${world.id}:${user.id}`
      : null;
  }
  warn() {
    if (this.warned) return;
    this.warned = true;
    this.host.ui.notifications.warn(
      localize(this.host, "RAT.CacheUnavailable")
    );
  }
  /** @param {string} context */
  read(context) {
    try {
      const key = this.key();
      if (!key) return null;
      const raw = this.host.localStorage?.getItem(key);
      if (!raw || raw.length > MAX_SIZE) return null;
      const saved = JSON.parse(raw);
      const elapsedMs = this.now() - saved.savedAt;
      if (
        saved.version !== 1 ||
        saved.state?.contextKey !== context ||
        !Number.isFinite(saved.savedAt) ||
        !Number.isFinite(elapsedMs) ||
        elapsedMs < 0
      ) {
        this.clear();
        return null;
      }
      const observers = observerIds(context, saved);
      if (observers.some(this.isRevoked)) {
        this.clear();
        return null;
      }
      return {
        observers,
        state: /** @type {import("../types/memory.js").MemoryCheckpoint} */ (
          saved.state
        ),
        images: /** @type {Record<string, string>} */ (saved.images ?? {}),
        elapsedMs
      };
    } catch {
      this.clear();
      return null;
    }
  }
  /** @param {import("./core/memory-store.js").MemoryStore} store @param {import("./foundry/marker-renderer.js").MarkerRenderer} renderer @param {boolean} force */
  save(store, renderer, force) {
    try {
      const key = this.key();
      const storage = this.host.localStorage;
      if (!key || !storage || (!force && this.now() - this.lastWrite < 500))
        return;
      const state = store.checkpoint();
      if (!state.records.length) {
        this.clear();
        return;
      }
      /** @type {Record<string, string>} */
      const images = Object.create(null);
      let size = JSON.stringify(state).length;
      for (const record of state.records) {
        const image = renderer.savedImage(record.tokenId);
        if (image && size + image.length < MAX_SIZE - 1000) {
          images[record.tokenId] = image;
          size += image.length;
        }
      }
      const data = JSON.stringify({
        version: 1,
        savedAt: this.now(),
        state,
        images,
        observers: [...this.observers]
      });
      if (data.length > MAX_SIZE) {
        this.clear();
        this.warn();
        return;
      }
      storage.setItem(key, data);
      this.lastWrite = this.now();
    } catch {
      // A stale checkpoint could otherwise resurrect an explicitly forgotten record.
      this.clear();
      this.warn();
    }
  }
  clear() {
    try {
      const key = this.key();
      if (key) this.host.localStorage?.removeItem(key);
    } catch {
      this.warn();
    }
  }
}
