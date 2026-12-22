import * as NodeEvents from "node:events";
import { describe, expect, it } from "vite-plus/test";

import { documentSignal } from "./documentSignal.ts";

describe("waiting for DevDesk", () => {
  it.each(["did-navigate", "render-process-gone", "destroyed"])(
    "ends with the page at %s and leaves no listener",
    (event) => {
      const page = Object.assign(new NodeEvents.EventEmitter(), { isDestroyed: () => false });
      const signal = documentSignal(page as never);
      expect(documentSignal(page as never)).toBe(signal);
      expect(signal.aborted).toBe(false);
      page.emit(event);
      expect(signal.aborted).toBe(true);
      expect(page.eventNames()).toEqual([]);
      // The page that comes after it waits on its own.
      expect(documentSignal(page as never).aborted).toBe(false);
    },
  );

  it("does not wait for a window that is already gone", () => {
    expect(documentSignal({ isDestroyed: () => true } as never).aborted).toBe(true);
  });
});
