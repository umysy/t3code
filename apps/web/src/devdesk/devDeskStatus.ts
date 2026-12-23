import type { DevDeskStatus } from "@t3tools/contracts";
import { useEffect, useSyncExternalStore } from "react";

// Unknown counts as usable: a click then finds out and explains.
let status: DevDeskStatus | undefined;
let latest = 0;
const listeners = new Set<() => void>();

/** Asks again, because DevDesk is installed, updated and rolled back without this app. */
export async function refreshDevDeskStatus(): Promise<void> {
  const request = ++latest;
  const answer = await window.desktopBridge?.devdesk?.status?.().catch(() => undefined);
  if (request !== latest || answer === status) return;
  status = answer;
  for (const listener of listeners) listener();
}

/** True while the installed DevDesk and this app have no launch version in common. */
export const isDevDeskIncompatible = () =>
  window.desktopBridge?.devdesk !== undefined && status === "incompatible";

const refresh = () => void refreshDevDeskStatus();

function subscribe(listener: () => void) {
  if (listeners.size === 0) window.addEventListener("focus", refresh);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) window.removeEventListener("focus", refresh);
  };
}

/** Checks when the entry appears and when the user comes back to the window. */
export function useDevDeskIncompatible(): boolean {
  useEffect(refresh, []);
  return useSyncExternalStore(subscribe, isDevDeskIncompatible);
}
