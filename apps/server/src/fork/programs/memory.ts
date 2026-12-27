import * as SecureRandom from "effect/crypto/SecureRandom";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type * as P from "@t3tools/contracts/programs";
import * as Effect from "effect/Effect";
import {
  key,
  type ProgramSource,
  type ProgramStore,
  type Observation,
  type Sample,
} from "./ports.ts";

export function memorySource(initial: readonly Observation[]) {
  const programs = new Map(initial.map((p) => [key(p.id), p]));
  const source: ProgramSource = {
    sample: Effect.sync((): Sample => ({ coverage: "ready", programs: [...programs.values()] })),
    projectUse: () => Effect.succeed([]),
    end: (id, revalidate) =>
      Effect.map(revalidate, (allowed) =>
        !allowed
          ? { kind: "incomplete", left: null }
          : programs.delete(key(id))
            ? { kind: "closed" }
            : { kind: "already-ended" },
      ),
  };
  return { programs, source };
}

export function memoryStore(): ProgramStore {
  const keeps = new Map<string, P.ProgramKeep>();
  const requests = new Map<string, P.ProgramRequest>();
  const investigations = new Map<ThreadId, Observation>();
  const entries: P.ProgramLogEntry[] = [];
  const intents = new Set<string>();
  let seq = 0;
  return {
    read: Effect.sync(() => ({ keeps, requests, investigations })),
    begin: () =>
      Effect.sync(() => {
        const id = SecureRandom.uuidV4Unsafe();
        intents.add(id);
        return id;
      }),
    write: (...changes) =>
      Effect.sync(() => {
        for (const { entry, request, removeRequest, investigation, intent } of changes) {
          const { action, program } = entry;
          if (action.kind === "kept") keeps.set(key(program), action.keep);
          if (
            action.kind === "ended" ||
            (action.kind === "close" &&
              (action.result.kind === "closed" || action.result.kind === "already-ended"))
          )
            keeps.delete(key(program));
          if (request) requests.set(request.id, request);
          if (removeRequest) requests.delete(removeRequest);
          if (intent) intents.delete(intent);
          if (investigation && action.kind === "investigation" && action.threadId)
            investigations.set(action.threadId, investigation);
          entries.unshift({ ...entry, seq: ++seq });
          if (entries.length > 1000) entries.pop();
        }
      }),
    forgetRequest: (id) =>
      Effect.sync(() => {
        requests.delete(id);
      }),
    log: (input) =>
      Effect.sync(() => ({
        entries: entries
          .filter(
            (e) =>
              (!input.program || key(input.program) === key(e.program)) &&
              (!input.projectId ||
                (e.owner.kind !== "unresolved" && e.owner.projectId === input.projectId)) &&
              (input.before === undefined || e.seq < input.before),
          )
          .slice(0, 100),
      })),
  };
}
