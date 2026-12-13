import type { Wakeups } from "@t3tools/client-runtime/connection";

type ThreadSample = { done: boolean; visible?: number; synced?: number; replyCommit?: number };
type ConnectionSample = { reason: string; answered?: number; connected?: number };

function quantiles(values: Array<number | undefined>) {
  const sorted = values.filter((value) => value !== undefined).sort((a, b) => a - b);
  const count = sorted.length;
  const stats = { count, total: values.length, last: values.at(-1) };
  if (!count) return { ...stats, p50: undefined, p95: undefined };
  return {
    ...stats,
    p50: sorted[Math.ceil(count * 0.5) - 1],
    p95: sorted[Math.ceil(count * 0.95) - 1],
  };
}

function append<T>(samples: T[], sample: T) {
  samples.push(sample);
  if (samples.length > 30) samples.shift();
  return sample;
}

export function createPreviewTimings(now: () => number) {
  const connections: ConnectionSample[] = [];
  const threads: ThreadSample[] = [];
  const listeners = new Set<() => void>();
  let revision = 0;
  const notify = () => {
    revision++;
    for (const listener of listeners) listener();
  };
  let current:
    | { key: string; expectedRun: string | undefined; start: number; sample: ThreadSample }
    | undefined;
  return {
    revision: () => revision,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    observe(): Wakeups.RecoveryObserver {
      let pending: { start: number; sample: ConnectionSample } | undefined;
      return (event) => {
        if (event === "cancelled") {
          pending = undefined;
          return;
        }
        if (event === "answered" || event === "connected") {
          if (!pending) return;
          pending.sample[event] = Math.round(now() - pending.start);
          notify();
          pending = undefined;
          return;
        }
        pending = { start: now(), sample: append(connections, { reason: event }) };
        notify();
      };
    },
    open(key: string, expectedRun: string | undefined) {
      current = {
        key,
        expectedRun,
        start: now(),
        sample: append(threads, { done: expectedRun !== undefined }),
      };
      notify();
    },
    record(key: string, stage: "visible" | "synced" | "replyCommit", completedRun?: string) {
      if (!current || current.key !== key || current.sample[stage] !== undefined) return;
      if (
        stage !== "visible" &&
        (stage === "replyCommit" || current.expectedRun !== undefined) &&
        current.expectedRun !== completedRun
      )
        return;
      current.sample[stage] = Math.round(now() - current.start);
      notify();
    },
    report() {
      return {
        threads,
        connections,
        summary: {
          visible: quantiles(threads.map((s) => s.visible)),
          replyCommit: quantiles(threads.filter((s) => s.done).map((s) => s.replyCommit)),
          synced: quantiles(threads.map((s) => s.synced)),
          answered: quantiles(connections.map((s) => s.answered)),
          connected: quantiles(connections.map((s) => s.connected)),
        },
      };
    },
  };
}
