export interface ObservationContext {
  sceneId: string;
  userId: string;
  levelId: string | null;
  sourceIds: string[];
  mode: string;
  permissionKey: string;
}
/** Whether the player has looked at a remembered place again since losing sight.
 * "initial": the place has not left view yet; "unseen": it has; "empty": seen again without the token.
 */
export type PlaceState = "initial" | "unseen" | "empty";
export interface SnapshotInput {
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
  scaleX: number;
  scaleY: number;
  levelId: string | null;
  texture: string | null;
  name: string;
  imageWidth?: number;
  imageHeight?: number;
  anchorX?: number;
  anchorY?: number;
  centerOffsetX?: number;
  centerOffsetY?: number;
  /** Elevation at which the token was visually tested; null when unknown, which disables place checks. */
  elevation?: number | null;
}
export interface CombatStamp {
  id: string;
  round: number;
  turn: number | null;
}
export interface Snapshot extends SnapshotInput {
  /** Offset from the observed top-left to the native token center. */
  centerOffsetX: number;
  centerOffsetY: number;
  /** Clockwise degrees from up, derived only from consecutive visual observations. */
  movementAngle: number;
  observedAt: number;
  combat: Readonly<CombatStamp> | null;
}
export interface MemoryRecord {
  tokenId: string;
  sceneId: string;
  contextKey: string;
  state: "observed" | "remembered";
  snapshot: Readonly<Snapshot>;
  expiresFrom: number;
  combatAgeFrom: number | null;
  place: PlaceState;
}
export interface MemoryPolicy {
  combatRounds: number;
  seconds: number;
  clearOnCombatEnd: boolean;
  retainUntilRediscovered: boolean;
}
export interface MemoryCheckpoint {
  contextKey: string;
  combat: CombatStamp | null;
  roundHighWater: number;
  records: Array<{
    tokenId: string;
    snapshot: Snapshot;
    ageMs: number;
    seenAgeMs: number;
    combatAgeFrom: number | null;
    /** Absent in checkpoints written before place checks existed. */
    place?: PlaceState;
  }>;
}
