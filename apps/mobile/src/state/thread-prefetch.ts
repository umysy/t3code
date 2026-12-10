import { EnvironmentRegistry, EnvironmentSupervisor } from "@t3tools/client-runtime/connection";
import { Persistence } from "@t3tools/client-runtime/platform";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { ThreadSnapshotLoader } from "@t3tools/client-runtime/state/threads";
import type {
  EnvironmentId,
  OrchestrationV2ThreadDetailSnapshot,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { useEffect } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "./atom-registry";

const PREFETCH_LIMIT = 6;
const PREFETCH_IDLE_DELAY_MS = 600;

interface PrefetchTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

const attemptedThreadKeys = new Set<string>();

const prefetchThreadSnapshot = Effect.fn("mobile.threadPrefetch.one")(function* (
  target: PrefetchTarget,
) {
  const cache = yield* Persistence.EnvironmentCacheStore;
  const existing = yield* cache
    .loadThread(target.environmentId, target.threadId)
    .pipe(Effect.orElseSucceed(() => Option.none<OrchestrationV2ThreadDetailSnapshot>()));
  if (Option.isSome(existing)) return;

  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const loader = yield* ThreadSnapshotLoader;
  const prepared = yield* registry
    .run(
      target.environmentId,
      EnvironmentSupervisor.EnvironmentSupervisor.pipe(
        Effect.flatMap((supervisor) => SubscriptionRef.get(supervisor.prepared)),
      ),
    )
    .pipe(Effect.orElseSucceed(() => Option.none()));
  if (Option.isNone(prepared)) return;

  const loaded = yield* loader.load(prepared.value, target.threadId);
  if (loaded._tag !== "present") return;

  const snapshot: OrchestrationV2ThreadDetailSnapshot =
    loaded.history !== undefined
      ? {
          snapshotSequence: loaded.snapshot.snapshotSequence,
          projection: loaded.snapshot.projection,
          historyCursor: loaded.history.historyCursor,
          hasMoreHistory: loaded.history.hasMoreHistory,
          latestLocalTurnOrdinal: loaded.history.latestLocalTurnOrdinal ?? null,
        }
      : loaded.snapshot;

  yield* cache.saveThread(target.environmentId, snapshot).pipe(Effect.ignore);
});

const prefetchRecentThreadsAtom = connectionAtomRuntime.fn(
  Effect.fn("mobile.threadPrefetch.batch")(function* (targets: ReadonlyArray<PrefetchTarget>) {
    for (const target of targets) {
      yield* prefetchThreadSnapshot(target).pipe(Effect.ignore);
    }
  }),
);

/**
 * Quietly warms SQLite with the top recently updated threads on connected
 * environments so threads created on desktop/web open immediately during a
 * future mobile reconnect instead of waiting for network sync.
 */
export function usePrefetchRecentThreads(input: {
  readonly visible: boolean;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly connectedEnvironmentIds: ReadonlySet<EnvironmentId>;
}) {
  const { visible, threads, connectedEnvironmentIds } = input;
  const candidateKey = !visible
    ? ""
    : threads
        .filter((thread) => connectedEnvironmentIds.has(thread.environmentId))
        .slice(0, PREFETCH_LIMIT)
        .map((thread) => `${thread.environmentId}\0${thread.id}`)
        .join("|");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- schedules low-priority SQLite cache prefetch for newly visible connected threads
  useEffect(() => {
    if (candidateKey === "") return;
    const targets: Array<PrefetchTarget> = [];
    for (const part of candidateKey.split("|")) {
      if (attemptedThreadKeys.has(part)) continue;
      const sep = part.indexOf("\0");
      if (sep <= 0) continue;
      attemptedThreadKeys.add(part);
      targets.push({
        environmentId: part.slice(0, sep) as EnvironmentId,
        threadId: part.slice(sep + 1) as ThreadId,
      });
    }
    if (targets.length === 0) return;

    const timer = setTimeout(() => {
      appAtomRegistry.set(prefetchRecentThreadsAtom, targets);
    }, PREFETCH_IDLE_DELAY_MS);

    return () => clearTimeout(timer);
  }, [candidateKey]);
}
