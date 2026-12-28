import type { Pose } from "@t3tools/client-runtime/state/factory";

// Two-frame desks adapted from DevDesk. Native text and focus targets live outside the canvas.
export function paint(canvas: HTMLCanvasElement, key: string, pose: Pose, helper: boolean) {
  const b = canvas.getContext("2d");
  if (!b) return;
  b.clearRect(0, 0, canvas.width, 36);
  let h = 7;
  for (const c of key) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const color = ["#5695df", "#dd8250", "#41ac88", "#ad78da", "#d45b80", "#45aaba"][h % 6]!;
  canvas.style.animationDelay = -(h % 850) + "ms";
  for (let frame = 0; frame < canvas.width / 32; frame++) {
    const box = (x: number, y: number, w: number, height: number, fill: string) => {
      b.fillStyle = fill;
      b.fillRect(
        x + 2 + 32 * frame,
        y + 3 - (pose === "ask" && x >= 21 && y < 9 ? 2 * frame : 0),
        w,
        height,
      );
    };
    const at = pose === "work";
    box(3, 30, 22, 1, "rgba(0,0,0,.18)");
    box(3, 9, 22, 7, "#a9794f");
    box(3, 9, 22, 1, "#c39466");
    box(3, 16, 22, 2, "#77512f");
    box(4, 18, 2, 3, "#5d3f25");
    box(22, 18, 2, 3, "#5d3f25");
    box(8, 1, 12, 9, "#15161a");
    box(13, 10, 2, 1, "#15161a");
    box(
      9,
      2,
      10,
      7,
      at ? "#10222b" : pose === "bad" ? "#7a1f26" : pose === "sleep" ? "#0b0c0f" : "#2a3038",
    );
    if (pose === "bad") {
      box(13, 3, 2, 3, "#ff9c9c");
      box(13, 7, 2, 1, "#ff9c9c");
    }
    if (pose === "done") box(12, 4, 4, 2, "#7ee0a1");
    box(21, 11, 2, 3, "#e8e3d8");
    box(5, 12, 3, 2, "#d8cfb8");
    const skin = ["#f0c8a0", "#d9a277", "#a8714b", "#f5d6b8"][h % 4]!,
      hair = ["#2b211c", "#5a3822", "#8a5a2b", "#1c1d26", "#74331f"][(h >>> 3) % 5]!;
    if (pose === "sleep") {
      box(9, 17, 10, 8, color);
      box(10, 24, 8, 3, "#30323b");
      box(9, 12, 9, 6, hair);
      box(8, 16, 3, 2, skin);
      box(17, 16, 3, 2, skin);
      return;
    }
    box(8, 21, 12, 7, "#30323b");
    box(9, 20, 10, 8, color);
    box(12, 28, 2, 2, "#23242b");
    box(15, 28, 2, 2, "#23242b");
    box(10, 12, 8, 9, skin);
    box(10, 12, 8, at ? 8 : 3, hair);
    if (at) {
      for (let i = 0; i < 3; i++)
        box(10, 3 + i * 2, 2 + (((h >>> i) + frame * 2) % 7), 1, "#89e4bb");
      box(7, 17 - frame, 2, 5, color);
      box(19, 18 + frame, 2, 4, color);
      box(7, 15 - frame, 2, 2, skin);
      box(19, 16 + frame, 2, 2, skin);
    } else {
      box(11, 16, 1, 2, "#222");
      box(16, 16, 1, 2, "#222");
      box(13, 19, 2, 1, "#8a4a3a");
      if (pose === "bad") {
        box(7, 13, 3, 3, skin);
        box(18, 13, 3, 3, skin);
        box(11, 0, 2, 2, "#aaa");
        box(15, -2, 3, 2, "#888");
      }
      if (pose === "ask") {
        box(19, 12, 2, 9, color);
        box(19, 10, 2, 2, skin);
        box(7, 21, 2, 5, color);
        box(21, 0, 7, 8, "#ffc44c");
        box(22, 8, 2, 1, "#ffc44c");
        box(23, 1, 3, 1, "#3a1a00");
        box(25, 2, 1, 2, "#3a1a00");
        box(24, 3, 1, 2, "#3a1a00");
        box(24, 6, 1, 1, "#3a1a00");
      }
    }
    if (helper) {
      box(9, 11, 10, 3, "#f5c431");
      box(11, 10, 6, 1, "#f5c431");
      box(8, 13, 12, 1, "#c79a18");
    }
  }
}
