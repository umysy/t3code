import { AppState } from "react-native";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { createLimitsRefresh } from "@t3tools/client-runtime/fork/usageRefresh";
import { serverEnvironment } from "../../state/server";

function splitEnvironmentIds(key: string): EnvironmentId[] {
  return key === "" ? [] : (JSON.parse(key) as string[]).map((id) => EnvironmentId.make(id));
}

export const { refreshEnvironmentLimits, limitsAutoRefreshSetAtom, limitsRefreshFailuresAtom } =
  createLimitsRefresh(
    "mobile",
    splitEnvironmentIds,
    {
      active: () => AppState.currentState === "active",
      subscribe: (update) => {
        const subscription = AppState.addEventListener("change", update);
        return () => subscription.remove();
      },
    },
    (registry, environmentId, fresh, signal) =>
      runAtomCommand(
        registry,
        serverEnvironment.refreshProviders,
        { environmentId, input: { limitsOnly: true, fresh } },
        { reportFailure: false, signal },
      ),
  );
