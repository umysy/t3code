import * as Effect from "effect/Effect";
import * as Windows from "../../process/windowsProcessEnvironment.ts";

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
