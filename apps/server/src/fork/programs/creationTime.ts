export function readCreationTime(
  { DataType, load }: typeof import("ffi-rs"),
  library: string,
  handle: bigint,
) {
  const created = Buffer.alloc(8);
  const ok = load({
    library,
    funcName: "GetProcessTimes",
    retType: DataType.I32,
    paramsType: [
      DataType.BigInt,
      DataType.U8Array,
      DataType.U8Array,
      DataType.U8Array,
      DataType.U8Array,
    ],
    paramsValue: [handle, created, Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8)],
  });
  if (!ok) return undefined;
  const ms = Number(created.readBigUInt64LE() / 10000n - 11644473600000n);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : undefined;
}
