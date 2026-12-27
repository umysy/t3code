import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type { EnvironmentUsageStatus } from "../state/usageSelection.ts";

const limitsRefreshAfter = new Map<EnvironmentId, number>();
const limitsRefreshes = new Map<
  EnvironmentId,
  {
    readonly done: Promise<unknown>;
    readonly automatic: boolean;
    readonly controller: AbortController;
  }
>();

/** The server answers as soon as it has the request; the readings follow on their own stream. */
const LIMITS_REFRESH_TIMEOUT_MS = 5_000;

function withRefreshTimeout<A>(
  refresh: Promise<A>,
  controller: AbortController,
): Promise<A | undefined> {
  let timer: Parameters<typeof clearTimeout>[0];
  return Promise.race([
    refresh,
    new Promise<undefined>((resolve) => {
      // oxlint-disable-next-line effecttsgo/global-timers -- this client boundary owns the request timeout
      timer = setTimeout(() => {
        controller.abort();
        resolve(undefined);
      }, LIMITS_REFRESH_TIMEOUT_MS);
    }),
  ]).finally(() => clearTimeout(timer));
}

export async function refreshUsageLimits<A>(
  environmentId: EnvironmentId,
  refresh: (signal?: AbortSignal) => Promise<A>,
  automatic = false,
): Promise<A | undefined> {
  const pending = limitsRefreshes.get(environmentId);
  if (pending !== undefined) {
    if (automatic) return;
    if (!pending.automatic) return (await pending.done) as A;
    pending.controller.abort();
  }
  const refreshAfter = limitsRefreshAfter.get(environmentId) ?? 0;
  // oxlint-disable-next-line effecttsgo/global-date -- plain async function that throttles automatic refreshes against a wall-clock cooldown
  if (automatic && Date.now() < refreshAfter) return;
  const controller = new AbortController();
  const entry = {
    done: withRefreshTimeout(
      Promise.resolve().then(() => refresh(controller.signal)),
      controller,
    ),
    automatic,
    controller,
  };
  limitsRefreshAfter.delete(environmentId);
  limitsRefreshes.set(environmentId, entry);
  try {
    const result = await entry.done;
    if (limitsRefreshes.get(environmentId) !== entry) return;
    if (
      result !== undefined &&
      !(
        typeof result === "object" &&
        result !== null &&
        "_tag" in result &&
        result._tag === "Failure"
      )
    ) {
      // Pages poll every minute. This only stops a second page or a quick return from asking again.
      // oxlint-disable-next-line effecttsgo/global-date -- plain async function that stamps the next allowed automatic refresh
      limitsRefreshAfter.set(environmentId, Date.now() + 30_000);
    }
    return result;
  } finally {
    if (limitsRefreshes.get(environmentId) === entry) limitsRefreshes.delete(environmentId);
  }
}

interface Activity {
  readonly active: () => boolean;
  readonly subscribe: (onChange: () => void) => () => void;
}

export function watchUsageLimits(activity: Activity, refresh: () => void) {
  const update = () => {
    if (activity.active()) refresh();
  };
  update();
  // Match the minute clock on the visible limits page. The server throttles provider reads.
  // oxlint-disable-next-line effecttsgo/global-timers -- shared UI subscription, disposed on unmount
  const timer = setInterval(update, 60_000);
  const unsubscribe = activity.subscribe(update);
  return () => {
    clearInterval(timer);
    unsubscribe();
  };
}

export function createLimitsRefresh(
  name: string,
  splitEnvironmentIds: (key: string) => EnvironmentId[],
  activity: Activity,
  request: (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    fresh: boolean,
    signal?: AbortSignal,
  ) => Promise<{ readonly _tag: string }>,
) {
  /**
   * Whether the most recent limits refresh request failed at the RPC boundary. Provider and
   * usage-source failures are published through the config stream instead. Not kept alive: the
   * limits view mounts it, and leaving the view forgets old request failures.
   */
  const limitsRefreshFailedAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(false).pipe(Atom.withLabel(`${name}:limits-refresh-failed:${environmentId}`)),
  );

  async function refreshEnvironmentLimits(
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    options: { readonly automatic?: boolean } = {},
  ): Promise<void> {
    const result = await refreshUsageLimits(
      environmentId,
      (signal) => request(registry, environmentId, options.automatic !== true, signal),
      options.automatic,
    );
    if (result === undefined) return;
    registry.set(limitsRefreshFailedAtom(environmentId), result._tag === "Failure");
  }

  // Only poll while the limits tab is mounted and the app is active.
  const limitsAutoRefreshAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const registry = get.registry;
      get.addFinalizer(
        watchUsageLimits(activity, () => {
          void refreshEnvironmentLimits(registry, environmentId, { automatic: true });
        }),
      );
    }).pipe(Atom.withLabel(`${name}:limits-auto-refresh:${environmentId}`)),
  );

  /** Keyed by a sorted, encoded id list so equal selections share one atom. */
  const limitsAutoRefreshSetAtom = Atom.family((environmentIds: string) =>
    Atom.make((get) => {
      for (const environmentId of splitEnvironmentIds(environmentIds)) {
        get(limitsAutoRefreshAtom(environmentId));
      }
    }),
  );

  const limitsRefreshFailuresAtom = Atom.family((environmentIds: string) =>
    Atom.make((get) =>
      splitEnvironmentIds(environmentIds).filter((environmentId) =>
        get(limitsRefreshFailedAtom(environmentId)),
      ),
    ),
  );

  return { refreshEnvironmentLimits, limitsAutoRefreshSetAtom, limitsRefreshFailuresAtom };
}

export function canKeepUsage(
  previous: readonly Pick<EnvironmentUsageStatus, "environmentId" | "summary">[],
  current: readonly Pick<EnvironmentUsageStatus, "environmentId" | "canReadDiagnostics">[],
) {
  return previous.every(
    ({ environmentId, summary }) =>
      summary === null ||
      current.some((entry) => entry.environmentId === environmentId && entry.canReadDiagnostics),
  );
}
