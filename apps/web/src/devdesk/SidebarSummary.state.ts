import { Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { environmentSummaries } from "../state/presentation";
import { environmentShell, expectsPrimaryEnvironment } from "../state/shell";
import { environmentThreadShells } from "../state/threads";
import { useUiStateStore } from "../uiStateStore";
import { createSidebarSummaryAtom } from "./SidebarSummary.logic";

export const sidebarSummaryAtom = createSidebarSummaryAtom({
  // The catalog is ready before primary discovery lands; an empty one proves nothing until then.
  catalogReadyAtom: Atom.make((get) => {
    const catalog = get(environmentCatalog.catalogValueAtom);
    return catalog.isReady && (catalog.entries.size > 0 || !expectsPrimaryEnvironment());
  }),
  environmentsAtom: environmentSummaries.environmentsAtom,
  shellStatusAtom: environmentShell.statusAtom,
  threadsAtom: environmentThreadShells.quietThreadShellsAtom,
  delegatedUnderParentAtom: environmentThreadShells.delegatedUnderParentAtom,
  localVisitsAtom: Atom.make((get) => {
    get.addFinalizer(
      useUiStateStore.subscribe((state) => get.setSelf(state.threadLastVisitedAtById)),
    );
    return useUiStateStore.getState().threadLastVisitedAtById;
  }),
});
