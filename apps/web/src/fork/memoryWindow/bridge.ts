import type { DesktopMemoryWindow } from "@t3tools/contracts/ipc";

/** Undefined outside the desktop app. */
export const memoryWindowBridge = (): DesktopMemoryWindow | undefined =>
  typeof window === "undefined" ? undefined : window.desktopBridge?.memoryWindow;

export const isMemoryWindow = (): boolean => memoryWindowBridge()?.active === true;
