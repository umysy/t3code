import type { DesktopBridge } from "@t3tools/contracts";
import { ipcRenderer } from "electron";

import { DEVDESK_OPEN_CHANNEL, DEVDESK_STATUS_CHANNEL, LAUNCH_VERSION } from "./channel.ts";

/** DevDesk exists for Windows only, so elsewhere the app shows no entry for it. */
export const devDeskBridge: Pick<DesktopBridge, "devdesk"> =
  // oxlint-disable-next-line t3code/no-global-process-runtime -- A sandboxed preload has no Effect runtime.
  process.platform === "win32"
    ? {
        devdesk: {
          open: (target) =>
            ipcRenderer.invoke(DEVDESK_OPEN_CHANNEL, { version: LAUNCH_VERSION, target }),
          status: () => ipcRenderer.invoke(DEVDESK_STATUS_CHANNEL),
        },
      }
    : {};
