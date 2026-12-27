import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { EnvironmentRegistry } from "../../connection/registry.ts";
import * as EnvironmentSupervisor from "../../connection/supervisor.ts";
import { safeErrorLogAttributes } from "../../errors/safeLog.ts";
import * as Persistence from "../../platform/persistence.ts";
import { followStreamInEnvironment } from "../../state/environmentStreams.ts";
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

// Reset the retained success itself so reconnecting or re-adding the host cannot reveal it.
export function resetWhileLocked<R, E>(runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>) {
  const locked = Atom.family((environmentId: EnvironmentId) =>
    runtime.atom(
      followStreamInEnvironment(environmentId, lockChanges, { onRemoved: Stream.make(true) }),
    ),
  );
  return (get: Atom.AtomContext, environmentId: EnvironmentId) => {
    if (!AsyncResult.getOrElse(get(locked(environmentId)), () => true)) return false;
    get.setSelf(AsyncResult.initial());
    return true;
  };
}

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
  Stream.callback<
    A,
    E,
    R | EnvironmentSupervisor.EnvironmentSupervisor | Persistence.EnvironmentCacheStore
  >((queue) =>
    lockChanges.pipe(
      Stream.tap((locked) => (locked ? Queue.offer(queue, hidden) : Effect.void)),
      Stream.switchMap((locked) =>
        Stream.fromEffect<
          void,
          E,
          R | EnvironmentSupervisor.EnvironmentSupervisor | Persistence.EnvironmentCacheStore
        >(locked ? clearCache : Stream.runForEach(stream, (value) => Queue.offer(queue, value))),
      ),
      Stream.runDrain,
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
