import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { EnvironmentRegistry } from "../../connection/registry.ts";
import * as EnvironmentSupervisor from "../../connection/supervisor.ts";
import { safeErrorLogAttributes } from "../../errors/safeLog.ts";
import * as Persistence from "../../platform/persistence.ts";
import { isLocked } from "./refusal.ts";

export const lockedInRegistry = (
  registry: EnvironmentRegistry["Service"],
  environmentId: EnvironmentId,
) =>
  registry.state(environmentId).pipe(
    Effect.map(isLocked),
    Effect.orElseSucceed(() => true),
  );

export const lockChanges = EnvironmentSupervisor.EnvironmentSupervisor.pipe(
  Effect.map(({ state }) =>
    SubscriptionRef.changes(state).pipe(Stream.map(isLocked), Stream.changes),
  ),
  Stream.unwrap,
);

const clearCache = Effect.gen(function* () {
  const { environmentId } = (yield* EnvironmentSupervisor.EnvironmentSupervisor).target;
  const cache = yield* Persistence.EnvironmentCacheStore;
  yield* cache.clear(environmentId).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not clear the cached threads of a locked environment.", {
        environmentId,
        ...safeErrorLogAttributes(error),
      }),
    ),
  );
});

/**
 * Closes `stream` while its environment is locked and shows `hidden` instead. Closing saves to
 * the cache, so the cache is cleared after it.
 */
export const hideWhileLocked = <A, E, R>(stream: Stream.Stream<A, E, R>, hidden: A) =>
  lockChanges.pipe(
    Stream.switchMap(
      (
        locked,
      ): Stream.Stream<
        A,
        E,
        R | EnvironmentSupervisor.EnvironmentSupervisor | Persistence.EnvironmentCacheStore
      > => (locked ? Stream.fromEffect(Effect.as(clearCache, hidden)) : stream),
    ),
  );

export const maskWhileLocked = <A, E, R>(stream: Stream.Stream<A, E, R>, hidden: A) =>
  lockChanges.pipe(Stream.switchMap((locked) => (locked ? Stream.make(hidden) : stream)));

/** Forgets what is kept in memory of an environment each time it locks, also when nobody reads it. */
export const forgetWhenLocked = (
  registry: EnvironmentRegistry["Service"],
  environmentId: EnvironmentId,
  forget: () => void,
) =>
  registry.followStream(environmentId, lockChanges).pipe(
    Stream.runForEach((locked) => (locked ? Effect.sync(forget) : Effect.void)),
    Effect.forkScoped,
  );

export const unlockedCacheWrite = Effect.gen(function* () {
  const { state } = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  return () => !isLocked(SubscriptionRef.getUnsafe(state));
});
