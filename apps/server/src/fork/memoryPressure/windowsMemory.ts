import * as NodeModule from "node:module";

import * as Context from "effect/Context";

// A single-executable server resolves packages on disk only through `require`.
const requireForFfi = NodeModule.createRequire(import.meta.url);

const KERNEL32 = "t3-memory-kernel32";
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
// MEMORYSTATUSEX: ullTotalPageFile (the commit limit) at 24, ullAvailPageFile at 32.
const MEMORY_STATUS_SIZE = 64;
// PROCESS_MEMORY_COUNTERS_EX on 64-bit Windows: PrivateUsage at 72.
const MEMORY_COUNTERS_SIZE = 80;
const FILETIME_UNIX_EPOCH_MS = 11_644_473_600_000;

export interface WindowsMemoryShape {
  readonly system: () => { readonly availableBytes: number; readonly limitBytes: number } | null;
  /** Null for a process that has exited or may not be queried. */
  readonly process: (
    pid: number,
  ) => { readonly commitBytes: number; readonly startedAt: number } | null;
}

const openNative = (): WindowsMemoryShape | null => {
  try {
    const { DataType, load, open } = requireForFfi("ffi-rs") as typeof import("ffi-rs");
    open({ library: KERNEL32, path: "kernel32.dll" });
    const closeHandle = (handle: bigint) =>
      load({
        library: KERNEL32,
        funcName: "CloseHandle",
        retType: DataType.I32,
        paramsType: [DataType.BigInt],
        paramsValue: [handle],
      });
    return {
      system: () => {
        const status = Buffer.alloc(MEMORY_STATUS_SIZE);
        status.writeUInt32LE(MEMORY_STATUS_SIZE, 0);
        const ok = load({
          library: KERNEL32,
          funcName: "GlobalMemoryStatusEx",
          retType: DataType.I32,
          paramsType: [DataType.U8Array],
          paramsValue: [status],
        });
        if (ok === 0) return null;
        return {
          limitBytes: Number(status.readBigUInt64LE(24)),
          availableBytes: Number(status.readBigUInt64LE(32)),
        };
      },
      process: (pid) => {
        const handle = load({
          library: KERNEL32,
          funcName: "OpenProcess",
          retType: DataType.BigInt,
          paramsType: [DataType.U32, DataType.I32, DataType.U32],
          paramsValue: [PROCESS_QUERY_LIMITED_INFORMATION, 0, pid],
        }) as bigint;
        if (handle === 0n) return null;
        try {
          const counters = Buffer.alloc(MEMORY_COUNTERS_SIZE);
          counters.writeUInt32LE(MEMORY_COUNTERS_SIZE, 0);
          const times = [0, 1, 2, 3].map(() => Buffer.alloc(8));
          const ok =
            load({
              library: KERNEL32,
              funcName: "K32GetProcessMemoryInfo",
              retType: DataType.I32,
              paramsType: [DataType.BigInt, DataType.U8Array, DataType.U32],
              paramsValue: [handle, counters, MEMORY_COUNTERS_SIZE],
            }) !== 0 &&
            load({
              library: KERNEL32,
              funcName: "GetProcessTimes",
              retType: DataType.I32,
              paramsType: [DataType.BigInt, ...times.map(() => DataType.U8Array)],
              paramsValue: [handle, ...times],
            }) !== 0;
          if (!ok) return null;
          return {
            commitBytes: Number(counters.readBigUInt64LE(72)),
            startedAt: Number(times[0]!.readBigUInt64LE(0) / 10_000n) - FILETIME_UNIX_EPOCH_MS,
          };
        } finally {
          closeHandle(handle);
        }
      },
    };
  } catch {
    return null;
  }
};

/** Null when kernel32 cannot be called, such as off Windows. */
export const WindowsMemory = Context.Reference<WindowsMemoryShape | null>(
  "t3/fork/memoryPressure/WindowsMemory",
  { defaultValue: openNative },
);
