import type { Pose } from "@t3tools/client-runtime/state/factory";

// Two-frame desks adapted from DevDesk. Native text and focus targets live outside the canvas.
export function paint(canvas: HTMLCanvasElement, key: string, pose: Pose, helper: boolean) {
  const b = canvas.getContext("2d");
  if (!b) return;
  b.clearRect(0, 0, canvas.width, 36);
  let h = 7;
  for (const c of key) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const color = ["#5695df", "#dd8250", "#41ac88", "#ad78da", "#d45b80", "#45aaba"][h % 6]!;
  const skin = ["#f0c8a0", "#d9a277", "#a8714b", "#f5d6b8"][h % 4]!;
  const hair = ["#2b211c", "#5a3822", "#8a5a2b", "#1c1d26", "#74331f"][(h >>> 3) % 5]!;
  const casing = "#3b414d",
    trousers = "#4d5570",
    shoes = "#343946",
    ink = "#222";
  canvas.style.animationDelay = -(h % 850) + "ms";
  for (let frame = 0; frame < canvas.width / 32; frame++) {
    const box = (x: number, y: number, w: number, height: number, fill: string) => {
      b.fillStyle = fill;
      b.fillRect(x + 2 + 32 * frame, y + 3, w, height);
    };
    const hat = (x: number, y: number) => {
      if (!helper) return;
      box(x + 1, y + 1, 10, 3, "#f5c431");
      box(x + 3, y, 6, 1, "#f5c431");
      box(x, y + 3, 12, 1, "#c79a18");
    };
    if (pose === "work") {
      box(3, 30, 22, 1, "rgba(0,0,0,.18)");
      box(3, 9, 22, 7, "#a9794f");
      box(3, 9, 22, 1, "#c39466");
      box(3, 16, 22, 2, "#77512f");
      box(4, 18, 2, 3, "#5d3f25");
      box(22, 18, 2, 3, "#5d3f25");
      box(8, 1, 12, 9, casing);
      box(13, 10, 2, 1, casing);
      box(9, 2, 10, 7, "#10222b");
      box(21, 11, 2, 3, "#e8e3d8");
      box(5, 12, 3, 2, "#d8cfb8");
      box(8, 21, 12, 7, trousers);
      box(9, 20, 10, 8, color);
      box(12, 28, 2, 2, shoes);
      box(15, 28, 2, 2, shoes);
      box(10, 12, 8, 9, skin);
      box(10, 12, 8, 8, hair);
      for (let i = 0; i < 3; i++)
        box(10, 3 + i * 2, 2 + (((h >>> i) + frame * 2) % 7), 1, "#89e4bb");
      box(7, 17 - frame, 2, 5, color);
      box(19, 18 + frame, 2, 4, color);
      box(7, 15 - frame, 2, 2, skin);
      box(19, 16 + frame, 2, 2, skin);
      hat(8, 10);
      continue;
    }
    // Whoever faces the viewer stands clear of the desk: a face in front of its wood is lost.
    box(0, 31, 29, 1, "rgba(0,0,0,.18)");
    box(1, 20, 2, 11, "#5d3f25");
    box(12, 20, 2, 11, "#5d3f25");
    box(0, 15, 15, 4, "#a9794f");
    box(0, 15, 15, 1, "#c39466");
    box(0, 19, 15, 2, "#77512f");
    box(1, 4, 13, 9, casing);
    box(6, 13, 3, 2, casing);
    box(2, 5, 11, 7, pose === "bad" ? "#7a1f26" : pose === "sleep" ? "#14161b" : "#26343c");

    box(18, 26, 3, 4, trousers);
    box(23, 26, 3, 4, trousers);
    box(18, 25, 8, 2, trousers);
    box(17, 30, 4, 1, shoes);
    box(23, 30, 4, 1, shoes);
    box(20, 17, 4, 2, skin);
    box(17, 19, 10, 6, color);
    box(18, 9, 8, 9, skin);
    box(17, 8, 10, 3, hair);
    box(17, 11, 1, 4, hair);
    box(26, 11, 1, 4, hair);
    if (pose === "sleep") {
      box(19, 14, 2, 1, ink);
      box(23, 14, 2, 1, ink);
    } else {
      box(20, 12, 1, 2, ink);
      box(23, 12, 1, 2, ink);
    }
    const armDown = (x: number) => {
      box(x, 19, 2, 5, color);
      box(x, 24, 2, 2, skin);
    };
    const armUp = (x: number, hand: number) => {
      box(x, hand + 2, 2, 21 - hand, color);
      box(x, hand, 2, 2, skin);
    };
    if (pose === "bad") {
      box(7, 6, 2, 3, "#ff9c9c");
      box(7, 10, 2, 1, "#ff9c9c");
      box(4, 1, 2, 2, "#aaa");
      box(8, -1, 3, 2, "#888");
      box(21, 15, 2, 2, "#8a3a34");
      armUp(15, 11);
      armUp(27, 11);
    } else if (pose === "done") {
      box(4, 8, 2, 2, "#7ee0a1");
      box(5, 9, 2, 2, "#7ee0a1");
      box(7, 8, 2, 2, "#7ee0a1");
      box(9, 6, 2, 2, "#7ee0a1");
      box(19, 15, 1, 1, "#8a3a34");
      box(24, 15, 1, 1, "#8a3a34");
      box(20, 15, 4, 1, "#fff");
      box(20, 16, 4, 1, "#8a3a34");
      armDown(15);
      armDown(27);
    } else if (pose === "ask") {
      const lift = -2 - frame;
      box(18, lift, 9, 7, "#ffc44c");
      box(21, 7 + lift, 2, 1, "#ffc44c");
      box(21, 1 + lift, 3, 1, "#3a1a00");
      box(23, 2 + lift, 1, 1, "#3a1a00");
      box(22, 3 + lift, 1, 1, "#3a1a00");
      box(22, 5 + lift, 1, 1, "#3a1a00");
      box(21, 16, 2, 1, "#8a3a34");
      armDown(15);
      armUp(27, 10);
    } else {
      box(21, 16, 2, 1, "#8a3a34");
      armDown(15);
      armDown(27);
      for (const [x, y] of [
        [20, 1],
        [25, -3],
      ] as const) {
        box(x, y, 4, 1, "#7f93c8");
        box(x + 2, y + 1, 1, 1, "#7f93c8");
        box(x + 1, y + 2, 1, 1, "#7f93c8");
        box(x, y + 3, 4, 1, "#7f93c8");
      }
    }
    hat(16, 6);
  }
}
