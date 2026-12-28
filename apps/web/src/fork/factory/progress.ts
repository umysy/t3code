import { progressBatches, progressCounts } from "@t3tools/client-runtime/state/factory";
import * as Atom from "effect/reactivity/Atom";
import { serverEnvironment } from "../../state/server";
import { liveShellEnvironmentIdsAtom } from "../../state/shell";
import { environmentThreadShells } from "../../state/threads";

export const noProgress = Atom.make<ReadonlyMap<string, string>>(new Map());
export const progress = Atom.make((get) => {
  const live = get(liveShellEnvironmentIdsAtom);
  const { current, batches } = progressBatches(
    get(environmentThreadShells.quietThreadShellsAtom),
    live,
  );
  const snapshots = [];
  for (const batch of batches) {
    const response = get(serverEnvironment.factoryProgress(batch));
    if (response._tag === "Success")
      snapshots.push({ environmentId: batch.environmentId, rows: response.value });
  }
  return progressCounts(current, snapshots);
}).pipe(Atom.setIdleTTL(0));
