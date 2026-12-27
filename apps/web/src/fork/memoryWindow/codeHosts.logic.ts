import type { EnvironmentPresentation } from "@t3tools/client-runtime/connection";
import type { EnvironmentCatalogState } from "@t3tools/client-runtime/state/connections";
import type { DesktopMemoryWindow } from "@t3tools/contracts/ipc";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

type CodeHosts = Parameters<DesktopMemoryWindow["setHosts"]>[0];

/** Null until the saved machines are read, as they would all look removed. */
export function readCodeHosts(
  catalog: EnvironmentCatalogState,
  presentations: ReadonlyMap<EnvironmentId, Pick<EnvironmentPresentation, "connection">>,
  holdsPass: (environmentId: EnvironmentId) => boolean,
): CodeHosts | null {
  if (!catalog.isReady) return null;
  const required: EnvironmentId[] = [];
  const notRequired: EnvironmentId[] = [];
  for (const [environmentId, { connection }] of presentations) {
    if (connection.locked || holdsPass(environmentId)) required.push(environmentId);
    else if (connection.phase === "connected") notRequired.push(environmentId);
  }
  return { known: [...catalog.entries.keys()], required, notRequired };
}
