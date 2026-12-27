import type { DesktopMemoryWindow } from "@t3tools/contracts/ipc";
import type * as Electron from "electron";

import { isAppearanceKey } from "./appearance.ts";
import * as Channels from "./channels.ts";

/** Runs before any app script reads localStorage, as the theme shows with the first paint. */
export function startMemoryWindow(
  ipcRenderer: Pick<Electron.IpcRenderer, "sendSync" | "invoke">,
): DesktopMemoryWindow {
  const storage = window.localStorage;
  const start:
    | { active?: boolean; eraseFailed?: boolean; appearance?: Record<string, string> }
    | undefined = ipcRenderer.sendSync(Channels.START_CHANNEL);
  const active = start?.active === true;
  if (active) {
    for (const [key, value] of Object.entries(start?.appearance ?? {})) storage.setItem(key, value);
  }

  let kept = "";
  // The window can be destroyed without a word, so what changed is told each time it loses focus.
  const keepAppearance = () => {
    const appearance: Record<string, string> = {};
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (key !== null && isAppearanceKey(key)) appearance[key] = storage.getItem(key) ?? "";
    }
    const next = JSON.stringify(appearance);
    if (next === kept) return;
    kept = next;
    void ipcRenderer.invoke(Channels.KEEP_APPEARANCE_CHANNEL, appearance);
  };
  window.addEventListener("blur", keepAppearance);
  window.addEventListener("pagehide", keepAppearance);

  return {
    active,
    eraseFailed: start?.eraseFailed === true,
    setHosts: (hosts) => {
      // The answer can be that this window goes away.
      keepAppearance();
      return ipcRenderer.invoke(Channels.SET_HOSTS_CHANNEL, hosts);
    },
    getDeviceKey: () => ipcRenderer.invoke(Channels.GET_DEVICE_KEY_CHANNEL),
    setDeviceKey: (key) => ipcRenderer.invoke(Channels.SET_DEVICE_KEY_CHANNEL, key),
  };
}
