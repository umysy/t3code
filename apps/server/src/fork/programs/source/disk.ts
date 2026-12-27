// oxlint-disable effecttsgo/node-builtin-import -- Native Windows worker and its atomic local cache.
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";
import * as DateTime from "effect/DateTime";
import type { ProjectUse } from "@t3tools/contracts/programs";
import { rawAsset } from "../../../rawAsset.ts";

const workerSource = rawAsset("fork/programs/source/size.raw.cjs");
const requireNative = NodeModule.createRequire(import.meta.url);
type Disk = NonNullable<ProjectUse["disk"]>;
const refresh = 24 * 3600_000;
export const normalize = (path: string) => NodePath.resolve(path).toLowerCase();
export function measure(
  paths: string[],
  roots: string[],
  report: (root: string, bytes: number, partial: boolean, done: boolean) => void,
) {
  const pending = new Set(paths);
  const worker = new NodeWorkerThreads.Worker(workerSource, {
    eval: true,
    workerData: { module: requireNative.resolve("koffi"), paths, roots },
  });
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node worker.
  const stop = () => worker.postMessage("stop");
  worker.on("message", ({ root, bytes, partial, done }) => {
    if (!pending.has(root)) return;
    report(root, bytes, partial, done);
    if (done) pending.delete(root);
    if (!pending.size) stop();
  });
  worker.on("error", () => pending.clear());
  return { stop, finished: new Promise<void>((resolve) => worker.once("exit", () => resolve())) };
}

export async function sizes(stateDir: string) {
  const folder = NodePath.join(stateDir, "fork");
  const file = NodePath.join(folder, "program-sizes.json");
  let key = "";
  const cache = new Map<string, Disk>();
  const progress = new Map<string, Disk>();
  try {
    const saved = JSON.parse(await NodeFSP.readFile(file, "utf8"));
    if (typeof saved.key === "string" && Array.isArray(saved.rows)) {
      key = saved.key;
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
  let retry = 0;
  let writes = Promise.resolve();
  function save() {
    const data = JSON.stringify({ key, rows: [...cache] });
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
      const roots = [
        ...new Set(paths.filter((p) => /^[a-z]:[\\/]/i.test(p)).map(normalize)),
      ].sort();
      const signature = JSON.stringify(roots);
      if (key !== signature) {
        running?.stop();
        running = undefined;
        key = signature;
        cache.clear();
        progress.clear();
        retry = 0;
      }
      const due = roots.filter((root) => {
        const last = cache.get(root);
        return !last || now - Date.parse(last.measuredAt) >= refresh;
      });
      if (!running && due.length && now >= retry) {
        retry = now + 60000;
        try {
          const task = measure(due, roots, (root, bytes, partial, done) => {
            if (running !== task) return;
            const value = { bytes, partial, measuredAt: DateTime.formatIso(DateTime.nowUnsafe()) };
            if (done) {
              progress.delete(root);
              cache.set(root, value);
              save();
            } else progress.set(root, value);
          });
          running = task;
          void task.finished.then(() => {
            if (running === task) running = undefined;
          });
        } catch {}
      }
      return (path: string) => cache.get(normalize(path)) ?? progress.get(normalize(path)) ?? null;
    },
    finished: () => running?.finished,
    async stop() {
      const task = running;
      task?.stop();
      await task?.finished;
      await writes;
    },
  };
}
