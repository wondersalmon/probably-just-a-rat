import { MODULE_ID } from "../constants.js";
import { sceneRetainsMemory, sceneMemoryMode } from "../settings.js";
import { PLAYER_MODE, PLAYER_SOURCE_IDS } from "../core/context.js";
import { placePoints } from "../core/snapshot.js";

/** Isolated native v14 boundary. External engine objects are intentionally opaque. */
export class VisibilityAdapter {
  /** @param {import("../../types/foundry.js").FoundryHost} host */
  constructor(host) {
    this.host = host;
  }
  lastVisibilityReason = "unchecked";
  /** Elevation of the points tested by the last visible() call. Foundry tests a token at half its
   * height, so the place must be tested there too rather than at the token's feet.
   * @type {{token: any, elevation: unknown}}
   */
  tested = { token: null, elevation: null };

  /** @param {string} reason */
  reject(reason) {
    this.lastVisibilityReason = reason;
    return false;
  }

  context() {
    const state = this.inspectContext();
    if (state.reason === "unsupported")
      throw new Error("Required Foundry v14 canvas API is unavailable.");
    return state.context;
  }

  /** Same context gate for observation and safe, target-independent status. */
  inspectContext() {
    const { canvas, game } = this.host;
    if (!canvas?.ready || !canvas.scene || !canvas.level || !game.user)
      return { reason: "no-scene", context: null };
    if (sceneMemoryMode(canvas.scene) === "disabled")
      return { reason: "disabled", context: null };
    if (!canvas.visibility?.tokenVision)
      return { reason: "token-vision", context: null };
    if (
      game.settings.get(MODULE_ID, "combatOnly") &&
      !sceneRetainsMemory(canvas.scene) &&
      !this.combat()
    )
      return { reason: "combat-only", context: null };
    if (
      typeof canvas.visibility._createVisibilityTestConfig !== "function" ||
      !canvas.app?.ticker?.add ||
      !this.host.PIXI?.Container ||
      !canvas.effects?.visionSources
    )
      return { reason: "unsupported", context: null };
    const sources = [...canvas.effects.visionSources.entries()].filter(
      ([_id, source]) => {
        const token = source.object;
        return (
          source.active &&
          !source.isPreview &&
          token &&
          !token.isPreview &&
          !token.document.hidden &&
          token.document.level === canvas.level.id &&
          (game.user.isGM
            ? token.controlled
            : token.actor?.testUserPermission(game.user, "OBSERVER"))
        );
      }
    );
    if (!sources.length)
      return {
        reason: game.user.isGM ? "select-token" : "no-source",
        context: null
      };
    const mode = JSON.stringify(
      sources
        // Temporary blindness changes the effective mode, not the source configuration.
        .map(([id, source]) => [
          id,
          source.data?.visionMode ?? source.visionMode?.id ?? "basic"
        ])
        .sort()
    );
    // Selecting one of several owned tokens changes a player's sources, not what they have seen.
    // A GM instead previews the view of the selected tokens, so those memories stay separate.
    const { isGM, role } = game.user;
    return {
      reason: sources.every(([_id, source]) => source.isBlinded)
        ? "blinded"
        : "active",
      context: {
        sceneId: canvas.scene.id,
        userId: game.user.id,
        levelId: canvas.level.id,
        sourceIds: isGM
          ? sources.map(([id]) => String(id))
          : [...PLAYER_SOURCE_IDS],
        mode: isGM ? mode : PLAYER_MODE,
        permissionKey: JSON.stringify(
          isGM
            ? [
                role,
                isGM,
                sources
                  .map(([id, source]) => [id, source.object.document.isOwner])
                  .sort()
              ]
            : [role, isGM]
        ),
        /** Changes whenever every target needs a fresh visibility test. */
        view: mode,
        sources: sources.map(([_id, source]) => source)
      }
    };
  }

  /** A player who may no longer observe a token must not keep what it showed them.
   * A token that merely stopped being a source, or was deleted, revokes nothing.
   * @param {string} tokenId
   */
  revoked(tokenId) {
    const { canvas, game } = this.host;
    if (game.user.isGM) return false;
    const actor = canvas.scene?.tokens?.get(tokenId)?.actor;
    return actor?.testUserPermission(game.user, "OBSERVER") === false;
  }

  /** Whether the whole remembered place is in ordinary sight. Never reads the token:
   * an unseen occupant must not influence the answer.
   * @param {Readonly<import("../../types/memory.js").Snapshot>} snapshot
   * @param {NonNullable<ReturnType<VisibilityAdapter["context"]>>} context
   * @returns {boolean | null} null when the place cannot be tested
   */
  placeVisible(snapshot, context) {
    const { canvas, CONFIG } = this.host;
    const points = placePoints(snapshot);
    if (!points.length) return null;
    try {
      const config = canvas.visibility._createVisibilityTestConfig(points, {
        object: null,
        tolerance: 0
      });
      const rect = canvas.dimensions.sceneRect;
      const inBuffer = points.every(point => !rect.contains(point.x, point.y));
      const sources = context.sources.filter(
        source =>
          !source.isBlinded && inBuffer !== rect.contains(source.x, source.y)
      );
      return config.tests.every(
        /** @param {any} test */ test =>
          sources.some(source =>
            ["basicSight", "lightPerception"].some(id => {
              const mode = source.object.document.detectionModes[id];
              return (
                mode &&
                CONFIG.Canvas.detectionModes[id]?.testVisibility(source, mode, {
                  ...config,
                  tests: [test]
                }) === true
              );
            })
          )
      );
    } catch {
      // A third-party detection mode may require a target. Losing this hint must not stop memory.
      return null;
    }
  }

  /** @param {any} token */
  candidate(token) {
    const doc = token.document;
    if (token.isPreview || doc.parent?.id !== this.host.canvas.scene?.id)
      return false;
    const override = doc.getFlag(MODULE_ID, "memory");
    if (override === "off") return false;
    if (override === "on") return true;
    return doc.disposition === this.host.CONST.TOKEN_DISPOSITIONS.HOSTILE;
  }

  /** Confirm native visual detection at the displayed geometry, not the document destination.
   * @param {any} token @param {NonNullable<ReturnType<VisibilityAdapter["context"]>>} context
   */
  visible(token, context) {
    const { canvas, CONFIG } = this.host;
    const doc = token.document;
    const mesh = token.mesh;
    if (doc.hidden) return this.reject("hidden");
    if (doc.level !== context.levelId) return this.reject("other-level");
    if (token.isPreview) return this.reject("preview");
    if (token.isFilteredOut) return this.reject("filtered");
    if (!token.visible) return this.reject("token-not-visible");
    if (!mesh?.visible) return this.reject("mesh-not-visible");
    if (!mesh.renderable) return this.reject("mesh-not-renderable");
    if (mesh.alpha === 0) return this.reject("transparent-mesh");
    const { x, y } = token.position;
    const center = token.getCenterPoint?.({ x, y }) ?? {
      x: x + token.w / 2,
      y: y + token.h / 2
    };
    // During asynchronous redraw or native animation updates, refuse an inconsistent representation.
    if (
      Math.abs(mesh.position.x - center.x) > 0.01 ||
      Math.abs(mesh.position.y - center.y) > 0.01
    )
      return this.reject("mesh-position-mismatch");
    const points = doc.getVisibilityTestPoints({
      x,
      y,
      elevation: mesh.elevation
    });
    this.tested = { token, elevation: points[0]?.elevation };
    const config = canvas.visibility._createVisibilityTestConfig(points, {
      object: token,
      tolerance: 0
    });
    const rect = canvas.dimensions.sceneRect;
    const inBuffer = points.every(
      /** @param {any} point */ point => !rect.contains(point.x, point.y)
    );
    // Deliberately exclude nonvisual senses and light sources granting omniscient vision.
    for (const source of context.sources) {
      if (source.isBlinded || inBuffer === rect.contains(source.x, source.y))
        continue;
      for (const id of ["basicSight", "lightPerception"]) {
        const mode = source.object.document.detectionModes[id];
        const detector = CONFIG.Canvas.detectionModes[id];
        if (mode && detector?.testVisibility(source, mode, config) === true) {
          this.lastVisibilityReason = "observed";
          return true;
        }
      }
      const mode = source.object.document.detectionModes.seeInvisibility;
      const detector = CONFIG.Canvas.detectionModes.seeInvisibility;
      if (
        !mode?.enabled ||
        detector?.testVisibility(source, mode, config) !== true
      )
        continue;
      // See Invisibility does not itself require illumination. Test each detected
      // point without the target's invisibility, using the SAME source's ordinary
      // sight/light modes. Never combine detection at one point with light at another.
      for (const test of config.tests) {
        const pointConfig = { ...config, tests: [test] };
        if (detector.testVisibility(source, mode, pointConfig) !== true)
          continue;
        for (const id of ["basicSight", "lightPerception"]) {
          const sightMode = source.object.document.detectionModes[id];
          const sightDetector = CONFIG.Canvas.detectionModes[id];
          if (
            sightMode &&
            sightDetector?.testVisibility(source, sightMode, {
              ...pointConfig,
              object: null
            }) === true
          ) {
            this.lastVisibilityReason = "observed";
            return true;
          }
        }
      }
    }
    return this.reject("visual-detection-failed");
  }

  /** Call only following visible(). @param {any} token */
  snapshot(token) {
    const mesh = token.mesh;
    const texture = mesh.texture ?? token.texture;
    const resource = texture?.baseTexture?.resource;
    const source = resource?.source;
    // PIXI Assets prefers ImageBitmap; its URL lives on the loaded resource, not the bitmap.
    const observedSrc =
      source?.currentSrc ||
      source?.src ||
      resource?.src ||
      resource?.url ||
      null;
    const animated =
      source?.tagName === "VIDEO" ||
      /\.(?:gif|webm|mp4|m4v)(?:[?#]|$)/i.test(observedSrc ?? "");
    // Native ring UVs shrink the subject inside an enlarged mesh. A plain Sprite
    // needs the inverse UV scale and its matching anchor to retain the visible size.
    const ringScale = token.hasDynamicRing
      ? token.ring?.textureScaleAdjustment
      : 1;
    const subjectScale =
      Number.isFinite(ringScale) && ringScale > 0 ? ringScale : 1;
    return {
      x: token.position.x,
      y: token.position.y,
      width: token.w,
      height: token.h,
      centerOffsetX: mesh.position.x - token.position.x,
      centerOffsetY: mesh.position.y - token.position.y,
      rotation: mesh.angle,
      scaleX: Math.sign(mesh.scale.x) || 1,
      scaleY: Math.sign(mesh.scale.y) || 1,
      imageWidth: (Math.abs(mesh.width) || token.w) / subjectScale,
      imageHeight: (Math.abs(mesh.height) || token.h) / subjectScale,
      anchorX: 0.5 + (mesh.anchor.x - 0.5) * subjectScale,
      anchorY: 0.5 + (mesh.anchor.y - 0.5) * subjectScale,
      levelId: token.document.level,
      elevation:
        this.tested.token === token && Number.isFinite(this.tested.elevation)
          ? Number(this.tested.elevation)
          : null,
      texture: animated || !texture?.valid ? null : observedSrc,
      name:
        this.host.game.settings.get(MODULE_ID, "showNames") &&
        (this.host.game.user.isGM ||
          token.document.disposition !==
            this.host.CONST.TOKEN_DISPOSITIONS.SECRET) &&
        token.document.name
          ? String(token.document.name)
          : ""
    };
  }

  combat() {
    const combat = this.host.game.combat;
    return combat?.started &&
      (combat.scene === null || combat.scene?.id === this.host.canvas.scene?.id)
      ? { id: combat.id, round: combat.round, turn: combat.turn ?? null }
      : null;
  }
}
