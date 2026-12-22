import type { EnvironmentThreadStatus } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";

import { scopedThreadKey } from "../lib/scopedEntities";

/** Grace period while navigation commits after tapping a thread row. */
export const OPENING_THREAD_HOLD_MS = 3_000;
/** Upper bound for a one-shot background catch-up if no synchronized marker arrives. */
export const MOBILE_DETAIL_CATCH_UP_TIMEOUT_MS = 10_000;
/** Idle TTL for retaining a recently left detail subscription before closing it. */
export const MOBILE_DETAIL_IDLE_RETENTION_TTL_MS = 30_000;
/** Maximum number of recently used inactive detail subscriptions retained on mobile. */
export const MOBILE_DETAIL_MAX_RETAINED = 4;
/** Maximum number of concurrent one-shot background catch-up subscriptions. */
export const MOBILE_DETAIL_MAX_CATCH_UP = 2;

type ThreadDetailHoldKind = "opening" | "catch-up" | "retained";

interface ThreadDetailHold {
  readonly key: string;
  kind: ThreadDetailHoldKind;
  readonly releaseMount: () => void;
  unsubscribe: (() => void) | null;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface ThreadDetailRetentionRegistry<A> {
  readonly mount: (atom: Atom.Atom<A>) => () => void;
  readonly subscribe: (atom: Atom.Atom<A>, listener: (value: A) => void) => () => void;
  readonly get: (atom: Atom.Atom<A>) => A;
}

export interface ThreadDetailRetentionControllerOptions<A> {
  readonly registry: ThreadDetailRetentionRegistry<A>;
  readonly stateAtom: (environmentId: EnvironmentId, threadId: ThreadId) => Atom.Atom<A>;
  readonly getStatus: (value: A) => EnvironmentThreadStatus;
  readonly openingHoldMs?: number;
  readonly catchUpTimeoutMs?: number;
  readonly idleRetentionTtlMs?: number;
  readonly maxRetainedCount?: number;
  readonly maxCatchUpCount?: number;
}

function isOneShotCatchUpSettled(status: EnvironmentThreadStatus): boolean {
  return status === "live" || status === "deleted" || status === "stale" || status === "offline";
}

/**
 * Coordinates mobile thread-detail lifecycle without duplicate subscriptions:
 * - Deduplicates opening holds, one-shot background catch-ups, and post-leave retention per key.
 * - Releases one-shot catch-up resources immediately once the synchronized marker arrives.
 * - Enforces explicit max counts and TTLs for all retained holds so sockets and timers stay bounded.
 */
export function createThreadDetailRetentionController<A>(
  options: ThreadDetailRetentionControllerOptions<A>,
) {
  const openingHoldMs = Math.max(0, options.openingHoldMs ?? OPENING_THREAD_HOLD_MS);
  const catchUpTimeoutMs = Math.max(
    0,
    options.catchUpTimeoutMs ?? MOBILE_DETAIL_CATCH_UP_TIMEOUT_MS,
  );
  const idleRetentionTtlMs = Math.max(
    0,
    options.idleRetentionTtlMs ?? MOBILE_DETAIL_IDLE_RETENTION_TTL_MS,
  );
  const maxRetainedCount = Math.max(0, options.maxRetainedCount ?? MOBILE_DETAIL_MAX_RETAINED);
  const maxCatchUpCount = Math.max(0, options.maxCatchUpCount ?? MOBILE_DETAIL_MAX_CATCH_UP);

  const holds = new Map<string, ThreadDetailHold>();
  const activeScreenCounts = new Map<string, number>();

  const clearHoldResources = (hold: ThreadDetailHold) => {
    if (hold.timer !== null) {
      clearTimeout(hold.timer);
      hold.timer = null;
    }
    if (hold.unsubscribe !== null) {
      const unsubscribe = hold.unsubscribe;
      hold.unsubscribe = null;
      unsubscribe();
    }
  };

  const releaseHold = (key: string) => {
    const hold = holds.get(key);
    if (hold === undefined) return;
    holds.delete(key);
    clearHoldResources(hold);
    hold.releaseMount();
  };

  const scheduleHoldExpiry = (hold: ThreadDetailHold, ttlMs: number) => {
    if (hold.timer !== null) {
      clearTimeout(hold.timer);
      hold.timer = null;
    }
    if (ttlMs === 0) {
      releaseHold(hold.key);
      return;
    }
    hold.timer = setTimeout(() => {
      if (holds.get(hold.key) === hold) {
        releaseHold(hold.key);
      }
    }, ttlMs);
  };

  const touchLru = (hold: ThreadDetailHold) => {
    holds.delete(hold.key);
    holds.set(hold.key, hold);
  };

  const enforceKindLimit = (kind: ThreadDetailHoldKind, limit: number) => {
    let count = 0;
    for (const hold of holds.values()) {
      if (hold.kind === kind) count += 1;
    }
    if (count <= limit) return;
    for (const [key, hold] of holds) {
      if (count <= limit) break;
      if (hold.kind !== kind) continue;
      releaseHold(key);
      count -= 1;
    }
  };

  const enforceRetainedCapacity = () => {
    // Opening and retained holds share the bounded recently-used budget.
    let count = 0;
    for (const hold of holds.values()) {
      if (hold.kind === "retained" || hold.kind === "opening") count += 1;
    }
    if (count <= maxRetainedCount) return;
    // Prefer evicting idle retained holds before an in-flight opening hold.
    for (const [key, hold] of holds) {
      if (count <= maxRetainedCount) break;
      if (hold.kind !== "retained") continue;
      releaseHold(key);
      count -= 1;
    }
    for (const [key, hold] of holds) {
      if (count <= maxRetainedCount) break;
      if (hold.kind !== "opening") continue;
      releaseHold(key);
      count -= 1;
    }
  };

  const startOpening = (environmentId: EnvironmentId, threadId: ThreadId) => {
    const key = scopedThreadKey(environmentId, threadId);
    if ((activeScreenCounts.get(key) ?? 0) > 0) return;
    const existing = holds.get(key);
    if (existing !== undefined) {
      if (existing.unsubscribe !== null) {
        const unsubscribe = existing.unsubscribe;
        existing.unsubscribe = null;
        unsubscribe();
      }
      existing.kind = "opening";
      touchLru(existing);
      scheduleHoldExpiry(existing, openingHoldMs);
      enforceRetainedCapacity();
      return;
    }
    if (maxRetainedCount === 0 || openingHoldMs === 0) return;
    const atom = options.stateAtom(environmentId, threadId);
    const releaseMount = options.registry.mount(atom);
    const hold: ThreadDetailHold = {
      key,
      kind: "opening",
      releaseMount,
      unsubscribe: null,
      timer: null,
    };
    holds.set(key, hold);
    scheduleHoldExpiry(hold, openingHoldMs);
    enforceRetainedCapacity();
  };

  const catchUpOnce = (environmentId: EnvironmentId, threadId: ThreadId) => {
    const key = scopedThreadKey(environmentId, threadId);
    if ((activeScreenCounts.get(key) ?? 0) > 0 || holds.has(key)) return;
    if (maxCatchUpCount === 0 || catchUpTimeoutMs === 0) return;
    const atom = options.stateAtom(environmentId, threadId);
    const releaseMount = options.registry.mount(atom);
    if (isOneShotCatchUpSettled(options.getStatus(options.registry.get(atom)))) {
      releaseMount();
      return;
    }
    const hold: ThreadDetailHold = {
      key,
      kind: "catch-up",
      releaseMount,
      unsubscribe: null,
      timer: null,
    };
    holds.set(key, hold);
    hold.unsubscribe = options.registry.subscribe(atom, (next) => {
      if (holds.get(key) !== hold) return;
      if (isOneShotCatchUpSettled(options.getStatus(next))) {
        releaseHold(key);
      }
    });
    // Guard against a synchronous transition between mount and subscribe.
    if (
      holds.get(key) === hold &&
      isOneShotCatchUpSettled(options.getStatus(options.registry.get(atom)))
    ) {
      releaseHold(key);
      return;
    }
    scheduleHoldExpiry(hold, catchUpTimeoutMs);
    enforceKindLimit("catch-up", maxCatchUpCount);
  };

  const activateScreen = (environmentId: EnvironmentId, threadId: ThreadId) => {
    const key = scopedThreadKey(environmentId, threadId);
    activeScreenCounts.set(key, (activeScreenCounts.get(key) ?? 0) + 1);
    if (holds.has(key)) {
      releaseHold(key);
    }
  };

  const retainOnLeave = (environmentId: EnvironmentId, threadId: ThreadId) => {
    const key = scopedThreadKey(environmentId, threadId);
    const nextCount = (activeScreenCounts.get(key) ?? 0) - 1;
    if (nextCount > 0) {
      activeScreenCounts.set(key, nextCount);
      return;
    }
    activeScreenCounts.delete(key);
    if (maxRetainedCount === 0 || idleRetentionTtlMs === 0) {
      return;
    }
    const existing = holds.get(key);
    if (existing !== undefined) {
      if (existing.unsubscribe !== null) {
        const unsubscribe = existing.unsubscribe;
        existing.unsubscribe = null;
        unsubscribe();
      }
      existing.kind = "retained";
      touchLru(existing);
      scheduleHoldExpiry(existing, idleRetentionTtlMs);
      enforceRetainedCapacity();
      return;
    }
    const atom = options.stateAtom(environmentId, threadId);
    const releaseMount = options.registry.mount(atom);
    const hold: ThreadDetailHold = {
      key,
      kind: "retained",
      releaseMount,
      unsubscribe: null,
      timer: null,
    };
    holds.set(key, hold);
    scheduleHoldExpiry(hold, idleRetentionTtlMs);
    enforceRetainedCapacity();
  };

  const release = (environmentId: EnvironmentId, threadId: ThreadId) => {
    releaseHold(scopedThreadKey(environmentId, threadId));
  };

  const disposeAll = () => {
    for (const key of Array.from(holds.keys())) {
      releaseHold(key);
    }
    activeScreenCounts.clear();
  };

  const snapshot = () => {
    const openingKeys: string[] = [];
    const catchUpKeys: string[] = [];
    const retainedKeys: string[] = [];
    for (const [key, hold] of holds) {
      if (hold.kind === "opening") openingKeys.push(key);
      else if (hold.kind === "catch-up") catchUpKeys.push(key);
      else retainedKeys.push(key);
    }
    return {
      activeKeys: Array.from(activeScreenCounts.keys()),
      openingKeys,
      catchUpKeys,
      retainedKeys,
      totalHeld: holds.size,
    };
  };

  return {
    startOpening,
    catchUpOnce,
    activateScreen,
    retainOnLeave,
    release,
    disposeAll,
    snapshot,
  };
}
