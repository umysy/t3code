import { AgentScope, type AgentScopeShape } from "@t3tools/shared/AgentScope";
import * as Effect from "effect/Effect";
import * as Windows from "../../process/windowsProcessEnvironment.ts";

const active = new WeakSet<AgentScopeShape>();
export const factoryActive = (scope: AgentScopeShape) => active.has(scope);
export const enableHooks = Effect.gen(function* () {
  const scope = yield* AgentScope;
  yield* Effect.acquireRelease(
    Effect.sync(() => active.add(scope)),
    () => Effect.sync(() => active.delete(scope)),
  );
});

// Store only a callback on the job. A session started while off can be sampled after restart.
export function registerReader(
  scope: AgentScopeShape,
  unit: string,
  session: string,
  ...args: Parameters<typeof shellReader>
) {
  try {
    let reader: ReturnType<typeof shellReader> | undefined;
    scope.registerShellReader?.(unit, session, (pids) =>
      factoryActive(scope) ? (reader ??= shellReader(...args))(pids) : Effect.succeed(null),
    );
  } catch {
    // A missing reader leaves the session unresolved.
  }
}

// Codex's own idle probe uses readable rows even when ownership evidence is incomplete.
export function codexBackgroundThreads(
  rows: ReadonlyMap<number, { readonly value: string | null }> | null,
) {
  return rows ? [...rows.values()].flatMap(({ value }) => (value ? [value] : [])) : [];
}

// A marker is evidence for the source to check, never authority to end a process.
export const shellReader = (
  variable: string,
  resolve: (mark: string) => { nativeThread: string | null; threadId: string | null },
) =>
  Effect.fn("ProgramEvidence.read")(function* (pids: readonly number[]) {
    const binding = yield* Windows.NativeBinding;
    if (!binding) return null;
    const rows = Windows.readNativeWindowsProcessEnvironments(binding, pids, variable, true);
    if (!rows || rows.size !== pids.length) return null;
    return [...rows].flatMap(([pid, row]) =>
      row.value && row.startTimeMs !== undefined
        ? [{ pid, startTimeMs: row.startTimeMs, ...resolve(row.value) }]
        : [],
    );
  });
