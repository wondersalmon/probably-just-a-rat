/**
 * Accept only an adapter-confirmed visual snapshot, never a TokenDocument.
 * Explicit fields keep Actor state and unknown document fields out of memory.
 * @param {import("../../types/memory.js").SnapshotInput} input
 * @param {number} observedAt
 * @param {import("../../types/memory.js").CombatStamp | null} combat
 * @param {number} [movementAngle] Clockwise degrees from up; independent of token artwork rotation.
 * @returns {Readonly<import("../../types/memory.js").Snapshot>}
 */
export function freezeSnapshot(input, observedAt, combat, movementAngle = 0) {
  const {
    x,
    y,
    width,
    height,
    rotation,
    scaleX,
    scaleY,
    levelId,
    texture,
    name
  } = input;
  const {
    imageWidth = width,
    imageHeight = height,
    anchorX = 0.5,
    anchorY = 0.5,
    centerOffsetX = width / 2,
    centerOffsetY = height / 2
  } = input;
  const elevation = Number.isFinite(input.elevation)
    ? Number(input.elevation)
    : null;
  if (
    ![
      x,
      y,
      width,
      height,
      rotation,
      scaleX,
      scaleY,
      imageWidth,
      imageHeight,
      anchorX,
      anchorY,
      centerOffsetX,
      centerOffsetY,
      movementAngle
    ].every(Number.isFinite) ||
    width <= 0 ||
    height <= 0 ||
    imageWidth <= 0 ||
    imageHeight <= 0 ||
    typeof name !== "string" ||
    (texture !== null && typeof texture !== "string") ||
    (levelId !== null && typeof levelId !== "string")
  )
    throw new TypeError("Invalid visual snapshot.");
  return Object.freeze({
    x,
    y,
    width,
    height,
    rotation,
    scaleX,
    scaleY,
    levelId,
    texture,
    name,
    imageWidth,
    imageHeight,
    anchorX,
    anchorY,
    centerOffsetX,
    centerOffsetY,
    elevation,
    movementAngle: ((movementAngle % 360) + 360) % 360,
    observedAt,
    combat: combat ? Object.freeze({ ...combat }) : null
  });
}

/** Points inside the frozen footprint. Built only from the snapshot, never from the token,
 * so checking the place cannot reveal where its former occupant is now.
 * @param {Readonly<import("../../types/memory.js").Snapshot>} snapshot
 */
export function placePoints(snapshot) {
  const { x, y, width, height, elevation } = snapshot;
  if (elevation === null || elevation === undefined) return [];
  const points = [];
  for (const dx of [0, -1, 1])
    for (const dy of [0, -1, 1]) {
      // Diagonals stay within a round token as well as a square one.
      const reach = dx && dy ? 0.28 : 0.4;
      points.push({
        x: x + width * (0.5 + dx * reach),
        y: y + height * (0.5 + dy * reach),
        elevation
      });
    }
  return points;
}
