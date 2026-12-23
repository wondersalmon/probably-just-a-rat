import { localize } from "../localization.js";

/** Asks before forgetting, because long memory may hold positions from other scenes. */
export class ClearMemoryDialog {
  /** @param {import("../../types/foundry.js").FoundryHost} host
   * @param {Pick<import("../observation-tracker.js").ObservationTracker, "clearScene" | "clearMemory" | "hasMemory">} tracker
   */
  constructor(host, tracker) {
    this.host = host;
    this.tracker = tracker;
  }
  open = false;
  disposed = false;

  available() {
    return this.tracker.hasMemory();
  }

  /** @returns {Promise<boolean>} whether anything was forgotten */
  async ask() {
    if (this.open || this.disposed) return false;
    const DialogV2 = this.host.foundry?.applications?.api?.DialogV2;
    if (!DialogV2) throw new Error("DialogV2 unavailable");
    // The choice concerns the scene shown now, even if another one is viewed before the answer.
    const sceneId = this.host.canvas?.ready ? this.host.canvas.scene?.id : null;
    this.open = true;
    try {
      const choice = await DialogV2.wait({
        window: {
          title: localize(this.host, "RAT.Clear.Name"),
          icon: "fa-solid fa-trash-can"
        },
        position: { width: 420 },
        content: `<p>${localize(this.host, "RAT.Clear.Question")}</p>`,
        rejectClose: false,
        buttons: [
          ...(sceneId
            ? [
                {
                  action: "scene",
                  label: localize(this.host, "RAT.Clear.Scene"),
                  icon: "fa-solid fa-map"
                }
              ]
            : []),
          {
            action: "all",
            label: localize(this.host, "RAT.Clear.All"),
            icon: "fa-solid fa-trash-can"
          },
          {
            action: "cancel",
            label: localize(this.host, "RAT.Clear.Cancel"),
            icon: "fa-solid fa-xmark",
            default: true
          }
        ]
      });
      if (this.disposed) return false;
      if (choice === "scene" && sceneId) this.tracker.clearScene(sceneId);
      else if (choice === "all") this.tracker.clearMemory();
      else return false;
      return true;
    } finally {
      this.open = false;
    }
  }

  dispose() {
    this.disposed = true;
  }
}
