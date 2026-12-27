import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, RunId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { serverEnvironment } from "../../state/server";
import { liveShellEnvironmentIdsAtom } from "../../state/shell";
import { environmentThreadShells } from "../../state/threads";

export const noProgress = Atom.make<ReadonlyMap<string, string>>(new Map());
export const progress = Atom.make((get) => {
  const live = get(liveShellEnvironmentIdsAtom);
  const groups = new Map<EnvironmentId, RunId[]>();
  const current = new Map<string, RunId>();
  for (const t of get(environmentThreadShells.quietThreadShellsAtom)) {
    const id = t.runtime?.activeRunId;
    if (!id || t.archivedAt !== null || !live.has(t.environmentId)) continue;
    const group = groups.get(t.environmentId) ?? [];
    group.push(id);
    groups.set(t.environmentId, group);
    current.set(scopedThreadKey(scopeThreadRef(t.environmentId, t.id)), id);
  }
  const results = new Map<string, string>();
  for (const [environmentId, ids] of groups) {
    ids.sort();
    for (let offset = 0; offset < ids.length; offset += 1000) {
      const response = get(
        serverEnvironment.factoryProgress({
          environmentId,
          input: { runIds: ids.slice(offset, offset + 1000) },
        }),
      );
      // An older host lacks this RPC. It should still have its offices.
      if (response._tag !== "Success") continue;
      for (const row of response.value) {
        const key = scopedThreadKey(scopeThreadRef(environmentId, row.threadId));
        if (current.get(key) === row.runId && row.total > 0)
          results.set(key, row.done + "/" + row.total);
      }
    }
  }
  return results;
}).pipe(Atom.setIdleTTL(0));
