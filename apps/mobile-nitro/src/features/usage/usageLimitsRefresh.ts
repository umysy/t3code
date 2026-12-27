import { currentAppState, onAppStateChange } from "../../platform/deviceSignals.ts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { createLimitsRefresh } from "@t3tools/client-runtime/fork/usageRefresh";
import { serverEnvironment } from "../../state/server.ts";

export function environmentIdsKey(environmentIds: Iterable<EnvironmentId>): string {
  return [...environmentIds].sort().join(",");
}

function splitEnvironmentIds(key: string): EnvironmentId[] {
  return key === "" ? [] : key.split(",").map((id) => EnvironmentId.make(id));
}

export const { refreshEnvironmentLimits, limitsAutoRefreshSetAtom, limitsRefreshFailuresAtom } =
  createLimitsRefresh(
    "nitro",
    splitEnvironmentIds,
    { active: () => currentAppState() === "active", subscribe: onAppStateChange },
    (registry, environmentId, fresh, signal) =>
      runAtomCommand(
        registry,
        serverEnvironment.refreshProviders,
        { environmentId, input: { limitsOnly: true, fresh } },
        { reportFailure: false, signal },
      ),
  );
