import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import type * as P from "@t3tools/contracts/programs";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { key, type Dependencies, type Observation, type Records, type Sample } from "./ports.ts";
import { failure } from "./operations.ts";
import type { ProgramFacts } from "./rules.ts";
export function sampling(
  source: Dependencies["source"],
  thread: Dependencies["thread"],
  previous: Map<string, Observation>,
) {
  const releasing = new Set<string>();
  let lastSeen: readonly Observation[] = [];
  const idle = new Map<ThreadId, number>();
  const episodes = new Map<string, { state: P.ProgramState; since: string }>();
  const closing = new Set<string>();
  const facts = Effect.fn("Programs.facts")(function* (
    p: Observation,
    records: Records,
    readThread = thread,
  ): Effect.fn.Return<ProgramFacts> {
    const base = {
      owner: p.owner,
      keep: records.keeps.get(key(p.id)) ?? null,
      closing: closing.has(key(p.id)),
    };
    if (p.owner.kind !== "command") return { ...base, thread: "unknown", idleSince: null };
    const id = p.owner.threadId;
    const work = yield* readThread(id);
    if (work.state !== "idle") idle.delete(id);
    else
      idle.set(id, Math.max(idle.get(id) ?? (yield* Clock.currentTimeMillis), work.lastWork ?? 0));
    return { ...base, thread: work.state, idleSince: idle.get(id) ?? null };
  });
  const sample = Effect.fn("Programs.sample")(function* () {
    const result = yield* source.sample;
    if (result.coverage === "ready") {
      if (result.unread?.size) {
        const retained = new Map<string, Observation>();
        for (const p of [...previous.values(), ...lastSeen])
          if (result.unread.has(p.sessionId))
            retained.set(key(p.id), { ...p, cpuPercent: null, memoryBytes: null, listening: null });
        for (const p of result.programs)
          if (!result.unread.has(p.sessionId)) retained.set(key(p.id), p);
        lastSeen = [...retained.values()];
        return { ...result, programs: lastSeen };
      }
      lastSeen = result.programs;
    } else {
      idle.clear();
      episodes.clear();
    }
    return result;
  });
  const lookup = Effect.fn("Programs.lookup")(function* (id: P.ProgramId) {
    const result = yield* sample();
    if (result.coverage !== "ready")
      return yield* failure(result.coverage === "unsupported" ? "unsupported" : "failed");
    const p = result.programs.find((p) => key(p.id) === key(id));
    if (
      (p && releasing.has(p.sessionId)) ||
      (result.unread?.size && (!p || result.unread.has(p.sessionId)))
    )
      return yield* failure("failed");
    return p;
  });
  function round() {
    const cache = new Map<ThreadId, Effect.Success<ReturnType<typeof thread>>>();
    const readThread: typeof thread = (id) =>
      Effect.suspend(() => {
        const value = cache.get(id);
        return value
          ? Effect.succeed(value)
          : Effect.tap(thread(id), (v) =>
              Effect.sync(() => {
                cache.set(id, v);
              }),
            );
      });
    return (p: Observation, records: Records) => facts(p, records, readThread);
  }
  return {
    sample,
    lookup,
    facts,
    round,
    closing,
    releasing,
    episodes,
    idle,
    get lastSeen() {
      return lastSeen;
    },
    forget(id: string) {
      lastSeen = lastSeen.filter((p) => key(p.id) !== id);
      episodes.delete(id);
    },
  };
}
export type Sampling = ReturnType<typeof sampling>;
export function projectTotals(
  rows: readonly P.ProjectUse[],
  result: Extract<Sample, { coverage: "ready" }>,
  programs: readonly Observation[],
) {
  if (!result.unread?.size) return rows;
  const affected = new Set<string>();
  let unknown = false;
  for (const session of result.unread) {
    const project = result.unreadProjects?.get(session);
    if (project) {
      affected.add(project);
      continue;
    }
    let known = false;
    for (const p of result.programs)
      if (p.sessionId === session && p.owner.kind !== "unresolved" && p.owner.projectId) {
        known = true;
        affected.add(p.owner.projectId);
      }
    if (!known) unknown = true;
  }
  return rows.map((row) => {
    if (!unknown && !affected.has(row.projectId)) return row;
    const known = programs.some(
      (p) =>
        !result.unread?.has(p.sessionId) &&
        p.owner.kind !== "unresolved" &&
        p.owner.projectId === row.projectId,
    );
    return { ...row, partial: true, ...(known ? {} : { cpuPercent: null, memoryBytes: null }) };
  });
}
