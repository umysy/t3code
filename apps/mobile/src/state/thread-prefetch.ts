import { EnvironmentRegistry, EnvironmentSupervisor } from "@t3tools/client-runtime/connection";
import { Persistence } from "@t3tools/client-runtime/platform";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { ThreadSnapshotLoader } from "@t3tools/client-runtime/state/threads";
import type {
  EnvironmentId,
  OrchestrationV2ThreadDetailSnapshot,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { useEffect, useMemo } from "react";
import { AppState } from "react-native";

import {
  captureMobileThreadCacheTicket,
  saveMobilePrefetchedThread,
} from "../connection/environment-cache-store";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "./atom-registry";
import { environmentThreads } from "./threads";

const PREFETCH_LIMIT = 6;
const PREFETCH_FAST_TOP_COUNT = 2;
const PREFETCH_IDLE_DELAY_MS = 1_200;
const PREFETCH_DONE_FAST_DELAY_MS = 150;
const PREFETCH_BETWEEN_THREADS_MS = 250;
const MAX_TRACKED_PREFETCH_KEYS = 64;

interface PrefetchTarget {
  readonly threadKey: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly updatedAtMs: number;
  readonly settled: boolean;
}

interface PrefetchBatchInput {
  readonly fastTargets: ReadonlyArray<PrefetchTarget>;
  readonly idleTargets: ReadonlyArray<PrefetchTarget>;
  readonly isCancelled: () => boolean;
}

// Bounded map of `${environmentId}\0${threadId}` -> latest confirmed cached updatedAtMs.
const prefetchedUpdatedAtMs = new Map<string, number>();

function recordPrefetched(threadKey: string, updatedAtMs: number) {
  prefetchedUpdatedAtMs.delete(threadKey);
  prefetchedUpdatedAtMs.set(threadKey, updatedAtMs);
  while (prefetchedUpdatedAtMs.size > MAX_TRACKED_PREFETCH_KEYS) {
    const oldest = prefetchedUpdatedAtMs.keys().next().value;
    if (oldest === undefined) break;
    prefetchedUpdatedAtMs.delete(oldest);
  }
}

function scheduleIdle(callback: () => void): () => void {
  const idleGlobal = globalThis as typeof globalThis & {
    readonly requestIdleCallback?: (cb: () => void, options?: { timeout?: number }) => number;
    readonly cancelIdleCallback?: (handle: number) => void;
  };
  if (typeof idleGlobal.requestIdleCallback === "function") {
    const handle = idleGlobal.requestIdleCallback(callback, { timeout: 2_000 });
    return () => idleGlobal.cancelIdleCallback?.(handle);
  }
  const handle = setTimeout(callback, 0);
  return () => clearTimeout(handle);
}

const waitForIdle = Effect.callback<void>((resume) => {
  const cancel = scheduleIdle(() => resume(Effect.void));
  return Effect.sync(cancel);
});

const prefetchThreadSnapshot = Effect.fn("mobile.threadPrefetch.one")(function* (
  target: PrefetchTarget,
  isCancelled: () => boolean,
) {
  if (isCancelled() || AppState.currentState !== "active") return;

  const cache = yield* Persistence.EnvironmentCacheStore;
  // Capture the cache mutation ticket BEFORE any async read/HTTP so any live save,
  // delete, or environment clear during prefetch cancels this conditional write.
  const ticketBeforeHttp = captureMobileThreadCacheTicket(
    cache,
    target.environmentId,
    target.threadId,
  );
  const existingBefore = yield* cache
    .loadThread(target.environmentId, target.threadId)
    .pipe(Effect.orElseSucceed(() => Option.none<OrchestrationV2ThreadDetailSnapshot>()));
  if (Option.isSome(existingBefore)) {
    const cachedMs = DateTime.toEpochMillis(existingBefore.value.projection.thread.updatedAt);
    if (cachedMs >= target.updatedAtMs) {
      recordPrefetched(target.threadKey, cachedMs);
      return;
    }
  }

  if (isCancelled() || AppState.currentState !== "active") return;

  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const entryBeforeHttp = (yield* SubscriptionRef.get(registry.entries)).get(target.environmentId);
  if (entryBeforeHttp === undefined) return;

  const loader = yield* ThreadSnapshotLoader;
  const prepared = yield* registry
    .run(
      target.environmentId,
      EnvironmentSupervisor.EnvironmentSupervisor.pipe(
        Effect.flatMap((supervisor) => SubscriptionRef.get(supervisor.prepared)),
      ),
    )
    .pipe(Effect.orElseSucceed(() => Option.none()));
  if (Option.isNone(prepared) || isCancelled() || AppState.currentState !== "active") return;

  const loaded = yield* loader.load(prepared.value, target.threadId);
  if (loaded._tag !== "present") return;

  // Recheck cancellation, environment registration identity, and newer cache writes
  // after HTTP completes so a late prefetch never overwrites a live update or recreates
  // a cleared/removed environment's row.
  if (isCancelled() || AppState.currentState !== "active") return;
  if ((yield* SubscriptionRef.get(registry.entries)).get(target.environmentId) !== entryBeforeHttp)
    return;

  const existingAfter = yield* cache
    .loadThread(target.environmentId, target.threadId)
    .pipe(Effect.orElseSucceed(() => Option.none<OrchestrationV2ThreadDetailSnapshot>()));
  if (Option.isSome(existingAfter)) {
    if (existingAfter.value.snapshotSequence >= loaded.snapshot.snapshotSequence) {
      recordPrefetched(
        target.threadKey,
        DateTime.toEpochMillis(existingAfter.value.projection.thread.updatedAt),
      );
      return;
    }
  } else if (Option.isSome(existingBefore)) {
    // Entry existed before HTTP and disappeared meanwhile (cleared or deleted); do not recreate it.
    return;
  }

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

  const saved = yield* saveMobilePrefetchedThread(
    cache,
    target.environmentId,
    snapshot,
    ticketBeforeHttp,
  ).pipe(Effect.orElseSucceed(() => false));
  if (saved) {
    environmentThreads.invalidateResumeIfOlder(
      appAtomRegistry,
      target.environmentId,
      target.threadId,
      snapshot.snapshotSequence,
    );
    recordPrefetched(
      target.threadKey,
      Math.max(target.updatedAtMs, DateTime.toEpochMillis(snapshot.projection.thread.updatedAt)),
    );
  }
});

const prefetchRecentThreadsAtom = connectionAtomRuntime.fn(
  Effect.fn("mobile.threadPrefetch.batch")(function* (input: PrefetchBatchInput) {
    const runTargets = Effect.fn("mobile.threadPrefetch.runTargets")(function* (
      targets: ReadonlyArray<PrefetchTarget>,
    ) {
      for (const [index, target] of targets.entries()) {
        if (input.isCancelled() || AppState.currentState !== "active") return;
        if (index > 0) {
          yield* Effect.sleep(`${PREFETCH_BETWEEN_THREADS_MS} millis`);
          if (input.isCancelled() || AppState.currentState !== "active") return;
        }
        yield* prefetchThreadSnapshot(target, input.isCancelled).pipe(Effect.ignore);
      }
    });

    if (input.fastTargets.length > 0) {
      yield* runTargets(input.fastTargets);
    }
    if (input.idleTargets.length > 0) {
      if (input.isCancelled() || AppState.currentState !== "active") return;
      if (input.fastTargets.length > 0) {
        yield* Effect.sleep(`${PREFETCH_IDLE_DELAY_MS} millis`);
        if (input.isCancelled() || AppState.currentState !== "active") return;
        yield* waitForIdle;
        if (input.isCancelled() || AppState.currentState !== "active") return;
      }
      yield* runTargets(input.idleTargets);
    }
  }),
);

/**
 * Quietly warms SQLite with the top recently updated threads across connected
 * environments after Home becomes idle, so both newly created and recently
 * updated desktop/web threads open immediately during a future mobile reconnect.
 */
export function usePrefetchRecentThreads(input: {
  readonly visible: boolean;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly connectedEnvironmentIds: ReadonlySet<EnvironmentId>;
}) {
  const { visible, threads, connectedEnvironmentIds } = input;
  const topCandidates = useMemo(() => {
    if (!visible || connectedEnvironmentIds.size === 0) return [] as ReadonlyArray<PrefetchTarget>;
    const top: Array<PrefetchTarget> = [];
    for (const thread of threads) {
      if (!connectedEnvironmentIds.has(thread.environmentId)) continue;
      const updatedAtMs = Date.parse(thread.updatedAt);
      if (!Number.isFinite(updatedAtMs)) continue;
      const entry: PrefetchTarget = {
        threadKey: `${thread.environmentId}\0${thread.id}`,
        environmentId: thread.environmentId,
        threadId: thread.id,
        updatedAtMs,
        settled: thread.runtime?.status !== "running",
      };
      if (top.length < PREFETCH_LIMIT) {
        top.push(entry);
        top.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
      } else if (updatedAtMs > top[top.length - 1]!.updatedAtMs) {
        top[top.length - 1] = entry;
        top.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
      }
    }
    return top;
  }, [visible, threads, connectedEnvironmentIds]);

  const candidateSignature = useMemo(
    () => topCandidates.map((t) => `${t.threadKey}\0${t.updatedAtMs}`).join("|"),
    [topCandidates],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- schedules low-priority SQLite cache prefetch for newly visible connected threads
  useEffect(() => {
    if (candidateSignature === "") return;
    const targets = topCandidates.filter(
      (candidate) => (prefetchedUpdatedAtMs.get(candidate.threadKey) ?? -1) < candidate.updatedAtMs,
    );
    if (targets.length === 0) return;

    // Fast-track the top 2 settled ("Done") threads or any previously tracked
    // thread that just finished, while keeping the remaining targets behind the
    // 1200ms + idle gate.
    const fastTargets = targets.filter(
      (target, index) =>
        target.settled &&
        (index < PREFETCH_FAST_TOP_COUNT || prefetchedUpdatedAtMs.has(target.threadKey)),
    );
    const fastSet = new Set(fastTargets);
    const idleTargets = targets.filter((target) => !fastSet.has(target));
    const hasFastTargets = fastTargets.length > 0;
    const delayMs = hasFastTargets ? PREFETCH_DONE_FAST_DELAY_MS : PREFETCH_IDLE_DELAY_MS;

    let cancelled = false;
    let cancelIdle: (() => void) | null = null;
    let unmountAtom: (() => void) | null = null;
    const timer = setTimeout(() => {
      if (cancelled || AppState.currentState !== "active") return;
      const runBatch = () => {
        if (cancelled || AppState.currentState !== "active") return;
        unmountAtom = appAtomRegistry.mount(prefetchRecentThreadsAtom);
        appAtomRegistry.set(prefetchRecentThreadsAtom, {
          fastTargets,
          idleTargets,
          isCancelled: () => cancelled,
        });
      };
      if (hasFastTargets) {
        runBatch();
      } else {
        cancelIdle = scheduleIdle(runBatch);
      }
    }, delayMs);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      cancelIdle?.();
      unmountAtom?.();
    };
  }, [candidateSignature, topCandidates]);
}
