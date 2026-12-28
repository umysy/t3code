// oxlint-disable unicorn/require-post-message-target-origin -- Node worker messages.
const { parentPort, workerData } = require("node:worker_threads");
const path = require("node:path");
const koffi = require(workerData.module);
const kernel = koffi.load("kernel32.dll");
const current = kernel.func("intptr_t GetCurrentThread()");
const priority = kernel.func("int SetThreadPriority(intptr_t, int)");
const attributes = kernel.func("uint32_t GetFileAttributesW(str16)");
const first = kernel.func("intptr_t FindFirstFileW(str16, void *)");
const next = kernel.func("int FindNextFileW(intptr_t, void *)");
const close = kernel.func("int FindClose(intptr_t)");
const error = kernel.func("uint32_t GetLastError()");
const reparse = 0x400;
const directory = 16;
const roots = new Set(workerData.roots);
const queue = workerData.paths.map((root) => ({
  root,
  dirs: [root],
  bytes: 0,
  partial: false,
  last: 0,
  handle: null,
}));
const record = Buffer.alloc(592);
function safe(dir, root) {
  const parts = [];
  for (let p = dir; ; p = path.dirname(p)) {
    parts.push(p);
    if (dir !== root || path.dirname(p) === p) break;
  }
  for (const p of parts.reverse()) {
    const flags = attributes(path.toNamespacedPath(p));
    if (flags === 0xffffffff) return false;
    if (flags & reparse) return false;
  }
  return true;
}
function step(task) {
  if (task.handle === null) {
    const dir = task.dirs.pop();
    task.dir = dir;
    if (!safe(dir, task.root)) {
      if (dir === task.root) task.bytes = null;
      task.partial = true;
      return;
    }
    const h = first(path.toNamespacedPath(path.join(dir, "*")), record);
    if (h === -1 || h === -1n) {
      if (error() !== 2) {
        task.partial = true;
        if (dir === task.root) task.bytes = null;
      }
      return;
    }
    task.handle = h;
  } else if (!next(task.handle, record)) {
    if (error() !== 18) task.partial = true;
    close(task.handle);
    task.handle = null;
    return;
  }
  const flags = record.readUInt32LE();
  if (flags & reparse) return;
  if (flags & directory) {
    const name = record.toString("utf16le", 44, 564).split("\0", 1)[0];
    if (name === "." || name === "..") return;
    const child = path.join(task.dir, name);
    if (!roots.has(child.toLowerCase())) task.dirs.push(child);
  } else task.bytes += record.readUInt32LE(28) * 4294967296 + record.readUInt32LE(32);
}
function turn() {
  const t = queue.shift();
  if (!t) return;
  const start = performance.now();
  for (let i = 0; i < 1024 && (t.handle !== null || t.dirs.length); i++) {
    step(t);
    if (performance.now() - start >= 4) break;
  }
  const done = t.handle === null && !t.dirs.length;
  if (done || start - t.last > 5000) {
    parentPort.postMessage({ root: t.root, bytes: t.bytes, partial: !done || t.partial, done });
    t.last = start;
  }
  if (!done) queue.push(t);
  if (queue.length) setImmediate(turn);
}
parentPort.on("message", () => {
  for (const t of queue) if (t.handle !== null) close(t.handle);
  queue.length = 0;
  parentPort.close();
});
if (!priority(current(), 0x10000)) priority(current(), -2);
turn();
