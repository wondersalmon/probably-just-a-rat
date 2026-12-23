/** One player's memory spans all of their vision sources and modes on a scene level.
 * These placeholders keep the key shape shared with a GM, who still previews one source set at a time.
 */
export const PLAYER_SOURCE_IDS = Object.freeze(["player"]);
export const PLAYER_MODE = "player";

/** @param {import("../../types/memory.js").ObservationContext} context */
export function contextKey(context) {
  const { sceneId, userId, levelId, sourceIds, mode, permissionKey } = context;
  if (!sceneId || !userId || !mode || !permissionKey || !sourceIds.length)
    throw new TypeError("A limited observation context is required.");
  return JSON.stringify([
    sceneId,
    userId,
    levelId,
    [...new Set(sourceIds)].sort(),
    mode,
    permissionKey
  ]);
}
