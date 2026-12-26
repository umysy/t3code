import { currentAppState, onAppStateChange } from "../../platform/deviceSignals.ts";
import { EnvironmentId } from "@t3tools/contracts";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { refreshUsageLimits } from "@t3tools/client-runtime/state/usage";
import { Atom, type AtomRegistry } from "effect/reactivity";

import { serverEnvironment } from "../../state/server.ts";

/**
 * Whether the most recent limits refresh request failed at the RPC boundary. Provider and
 * usage-source failures are published through the config stream instead. Not kept alive: the
 * limits view mounts it, and leaving the view forgets old request failures.
 */
const limitsRefreshFailedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(false).pipe(Atom.withLabel(`nitro:limits-refresh-failed:${environmentId}`)),
);

export async function refreshEnvironmentLimits(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  options: { readonly automatic?: boolean } = {},
): Promise<void> {
  // One refresh runs per environment at a time, so results land in the order
  // they were started and the newest outcome always wins.
  const result = await refreshUsageLimits(
    environmentId,
    (signal) =>
      runAtomCommand(
        registry,
        serverEnvironment.refreshProviders,
        { environmentId, input: { limitsOnly: true, fresh: options.automatic !== true } },
        { reportFailure: false, signal },
      ),
    options.automatic,
  );
  if (result === undefined) return;
  registry.set(limitsRefreshFailedAtom(environmentId), result._tag === "Failure");
}

// Only poll while the limits tab is mounted and the app is active.
const limitsAutoRefreshAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const registry = get.registry;
    const refresh = () => {
      if (currentAppState() === "active")
        void refreshEnvironmentLimits(registry, environmentId, { automatic: true });
    };
    refresh();
    // An open page follows a running agent. The server decides whether a provider is read again.
    const timer = setInterval(refresh, 60_000);
    const subscription = onAppStateChange((state) => {
      if (state === "active") refresh();
    });
    get.addFinalizer(() => {
      clearInterval(timer);
      subscription();
    });
  }).pipe(Atom.withLabel(`nitro:limits-auto-refresh:${environmentId}`)),
);

export function environmentIdsKey(environmentIds: Iterable<EnvironmentId>): string {
  return [...environmentIds].sort().join(",");
}

function splitEnvironmentIds(key: string): EnvironmentId[] {
  return key === "" ? [] : key.split(",").map((id) => EnvironmentId.make(id));
}

/** Keyed by a sorted, comma-joined id list so equal selections share one atom. */
export const limitsAutoRefreshSetAtom = Atom.family((environmentIds: string) =>
  Atom.make((get) => {
    for (const environmentId of splitEnvironmentIds(environmentIds)) {
      get(limitsAutoRefreshAtom(environmentId));
    }
  }),
);

export const limitsRefreshFailuresAtom = Atom.family((environmentIds: string) =>
  Atom.make((get) =>
    splitEnvironmentIds(environmentIds).filter((environmentId) =>
      get(limitsRefreshFailedAtom(environmentId)),
    ),
  ),
);
