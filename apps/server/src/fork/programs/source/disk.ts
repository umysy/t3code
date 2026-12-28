// oxlint-disable effecttsgo/node-builtin-import -- Native Windows worker and its atomic local cache.
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import type { ProjectUse } from "@t3tools/contracts/programs";
import { rawAsset } from "../../../rawAsset.ts";

const requireNative = NodeModule.createRequire(import.meta.url);
type Disk = NonNullable<ProjectUse["disk"]>;
const refresh = 24 * 3600_000;
export const normalize = (path: string) => NodePath.resolve(path).toLowerCase();
/** What is left of a folder when its measurement stops early. */
interface Rest {
  root: string;
  dirs: string[];
  bytes: number;
  partial: boolean;
}
function measure(
  paths: string[],
  roots: string[],
  report: (root: string, bytes: number | null, partial: boolean, done: boolean) => void,
  left: ReadonlyMap<string, Rest> = new Map(),
) {
  const pending = new Set(paths);
  const tasks = paths.map(
    (root): Rest => left.get(root) ?? { root, dirs: [root], bytes: 0, partial: false },
  );
  let unfinished: Rest[] | undefined;
  const worker = new NodeWorkerThreads.Worker(rawAsset("fork/programs/source/size.raw.cjs"), {
    eval: true,
    workerData: { module: requireNative.resolve("koffi"), tasks, roots },
  });
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node worker.
  const stop = () => worker.postMessage("stop");
  worker.on("message", ({ rest, root, bytes, partial, done }) => {
    if (rest) {
      // Asked to stop twice, only the first answer holds what is left.
      unfinished ??= rest;
      void worker.terminate();
      return;
    }
    if (!pending.has(root)) return;
    report(root, bytes, partial, done);
    if (done) pending.delete(root);
    if (!pending.size) stop();
  });
  worker.on("error", () => pending.clear());
  return {
    stop,
    finished: new Promise<Rest[]>((resolve) =>
      worker.once("exit", () => resolve(unfinished ?? [])),
    ),
  };
}

export async function sizes(stateDir: string) {
  const folder = NodePath.join(stateDir, "fork");
  const file = NodePath.join(folder, "program-sizes.json");
  let roots: string[] = [];
  const cache = new Map<string, Disk>();
  const progress = new Map<string, Disk>();
  try {
    const saved = JSON.parse(await NodeFSP.readFile(file, "utf8"));
    if (typeof saved.key === "string" && Array.isArray(saved.rows)) {
      const previous = JSON.parse(saved.key);
      if (!Array.isArray(previous) || !previous.every((r) => typeof r === "string"))
        throw new Error("Invalid roots");
      roots = previous;
      for (const [root, disk] of saved.rows) {
        if (
          typeof root === "string" &&
          Number.isSafeInteger(disk.bytes) &&
          disk.bytes >= 0 &&
          typeof disk.partial === "boolean" &&
          typeof disk.measuredAt === "string" &&
          Number.isFinite(Date.parse(disk.measuredAt))
        )
          cache.set(root, disk);
      }
    }
  } catch {}
  let running: ReturnType<typeof measure> | undefined;
  const retry = new Map<string, number>();
  const invalidated = new Set<string>();
  const left = new Map<string, Rest>();
  let writes = Promise.resolve();
  function save() {
    const data = JSON.stringify({ key: JSON.stringify(roots), rows: [...cache] });
    writes = writes
      .then(async () => {
        await NodeFSP.mkdir(folder, { recursive: true });
        await NodeFSP.writeFile(file + ".tmp", data);
        await NodeFSP.rename(file + ".tmp", file);
      })
      .catch(() => {});
  }
  return {
    update(paths: readonly string[], now: number) {
      const next = [...new Set(paths.filter((p) => /^[a-z]:[\\/]/i.test(p)).map(normalize))].sort();
      const changed = [
        ...roots.filter((root) => !next.includes(root)),
        ...next.filter((root) => !roots.includes(root)),
      ];
      if (changed.length) {
        for (const root of [...roots, ...next]) {
          const prefix = root.endsWith(NodePath.sep) ? root : root + NodePath.sep;
          if (!changed.some((path) => path === root || path.startsWith(prefix))) continue;
          invalidated.add(root);
          cache.delete(root);
          progress.delete(root);
          retry.delete(root);
          left.delete(root);
        }
        roots = next;
        save();
      }
      const due = roots.filter((root) => {
        const last = cache.get(root);
        return (
          now >= (retry.get(root) ?? 0) && (!last || now - Date.parse(last.measuredAt) >= refresh)
        );
      });
      if (!running && due.length) {
        invalidated.clear();
        for (const root of due) retry.set(root, now + 60000);
        const report = (root: string, bytes: number | null, partial: boolean, done: boolean) => {
          if (invalidated.has(root)) return;
          if (bytes === null) {
            cache.delete(root);
            progress.delete(root);
            save();
            return;
          }
          const value = { bytes, partial, measuredAt: DateTime.formatIso(DateTime.nowUnsafe()) };
          if (done) {
            progress.delete(root);
            left.delete(root);
            cache.set(root, value);
            save();
          } else progress.set(root, value);
        };
        const task = measure(due, roots, report, left);
        for (const root of due) left.delete(root);
        running = task;
        void task.finished.then((rest) => {
          for (const task of rest) if (!invalidated.has(task.root)) left.set(task.root, task);
          running = undefined;
        });
      }
      return (path: string) => cache.get(normalize(path)) ?? progress.get(normalize(path)) ?? null;
    },
    finished: () => running?.finished,
    async stop() {
      for (const root of roots) if (!cache.has(root)) retry.delete(root);
      // It stays the running one until its rest is known, so that the next goes on from there.
      running?.stop();
      await running?.finished;
      await writes;
    },
  };
}

/** Only stream subscribers own a worker. Sampling publishes roots and reads the last cache. */
export function folderUsage(stateDir: string, open = sizes) {
  let paths: readonly string[] = [];
  let viewers = 0;
  let cache: Promise<Awaited<ReturnType<typeof sizes>>> | undefined;
  let lookup: ((path: string) => Disk | null) | undefined;
  let failed = false;
  const update = Effect.gen(function* () {
    const disk = yield* Effect.promise(() => (cache ??= open(stateDir)));
    const now = yield* Clock.currentTimeMillis;
    lookup = disk.update(paths, now);
    failed = false;
  }).pipe(
    Effect.catchCause((cause) => {
      if (failed) return Effect.void;
      failed = true;
      return Effect.logWarning("Folder measurements unavailable", cause);
    }),
  );
  const watch = Effect.acquireRelease(
    Effect.sync(() => {
      viewers++;
    }),
    () =>
      Effect.suspend(() => {
        if (--viewers || !cache) return Effect.void;
        const current = cache;
        return Effect.promise(async () => {
          await (await current).stop();
        }).pipe(
          Effect.catchCause((cause) => Effect.logWarning("Cannot stop folder measurement", cause)),
        );
      }),
  );
  return {
    snapshot(roots: readonly string[]) {
      paths = roots;
      return lookup;
    },
    watch: Effect.as(watch, update),
  };
}
