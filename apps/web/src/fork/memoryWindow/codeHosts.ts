import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { environmentCatalog } from "~/connection/catalog";
import { environmentPresentations } from "~/state/presentation";
import { environmentUnlock } from "../verificationCode/state";
import { memoryWindowBridge } from "./bridge";
import { readCodeHosts } from "./codeHosts.logic";

export const codeHostsAtom = Atom.make((get) => {
  const holdsPass = AsyncResult.getOrElse(get(environmentUnlock.holdsPass), () => null);
  return holdsPass === null
    ? null
    : readCodeHosts(
        get(environmentCatalog.catalogValueAtom),
        get(environmentPresentations.presentationsAtom),
        holdsPass,
      );
}).pipe(Atom.withLabel("fork:memory-window:code-hosts"));

/** Tells the desktop app when a window may go back to storing on disk. */
export function startCodeHostReports(registry: AtomRegistry.AtomRegistry): void {
  const bridge = memoryWindowBridge();
  // An ordinary window asks the person first; see EraseStorageNotice.
  if (!bridge?.active) return;
  let reported = "";
  registry.subscribe(
    codeHostsAtom,
    (hosts) => {
      const next = JSON.stringify(hosts);
      if (hosts === null || next === reported) return;
      reported = next;
      void bridge.setHosts(hosts);
    },
    { immediate: true },
  );
}
