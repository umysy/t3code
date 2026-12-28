import type { CliPeer } from "../ports.ts";
import * as NodeModule from "node:module";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Extract a Windows image basename synchronously.
import * as NodePath from "node:path";

const requireNative = NodeModule.createRequire(import.meta.url);
let instance = 0;

export interface Proof {
  agent: "codex" | "claude";
  mark: string;
  thread: string;
  rootPid: number;
}
const markers = {
  codex: {
    required: ["CODEX_THREAD_ID", "CODEX_TOOL_CALL_ID", "CODEX_SESSION_ID"],
    forbidden: ["T3CODE_MCP_SERVER"],
  },
  claude: {
    required: [
      "CLAUDECODE",
      "CLAUDE_CODE_SESSION_ID",
      "CLAUDE_CODE_CHILD_SESSION",
      "CLAUDE_PID",
      "CLAUDE_CODE_EXECPATH",
      "T3CODE_THREAD_ID",
    ],
    forbidden: ["T3CODE_MCP_SERVER", "CLAUDE_PROJECT_DIR", "CLAUDE_CODE_LAUNCHED_BY_SESSION_IDS"],
  },
};
export function nativeWindows() {
  const { load, open, close, DataType: D } = requireNative("ffi-rs") as typeof import("ffi-rs");
  const id = ++instance;
  const libraries: string[] = [];
  const release = () => {
    for (const library of libraries.splice(0)) close(library);
  };
  const libraryFor = (path: string) => {
    const library = "programs-" + id + "-" + path;
    try {
      open({ library, path });
      libraries.push(library);
      return library;
    } catch (error) {
      release();
      throw error;
    }
  };
  const kernel = libraryFor("kernel32.dll");
  const nt = libraryFor("ntdll.dll");
  const tcp = libraryFor("iphlpapi.dll");
  function call(library: string, funcName: string, ...args: (number | bigint | Buffer)[]) {
    return load({
      library,
      funcName,
      retType: D.I32,
      paramsType: args.map((x) =>
        typeof x === "number" ? D.U32 : typeof x === "bigint" ? D.BigInt : D.U8Array,
      ),
      paramsValue: args,
    }) as number;
  }
  function tcpRows(family: number, tableClass: number) {
    const size = Buffer.alloc(4);
    let table = Buffer.alloc(8192);
    for (let attempt = 0; ; attempt++) {
      size.writeUInt32LE(table.length);
      const status = call(tcp, "GetExtendedTcpTable", table, size, 0, family, tableClass, 0);
      if (status === 0) break;
      if (status !== 122 || attempt >= 3 || size.readUInt32LE() > 16 * 1024 * 1024) return null;
      table = Buffer.alloc(size.readUInt32LE());
    }

    const count = table.readUInt32LE();
    const stride = family === 2 ? 24 : 56;
    if (4 + stride * count > table.length) return null;
    return { table, count, stride };
  }
  function listeners() {
    const result = new Set<number>();
    for (const family of [2, 23]) {
      const rows = tcpRows(family, 3);
      if (!rows) return null;
      for (let i = 1; i <= rows.count; i++) result.add(rows.table.readUInt32LE(i * rows.stride));
    }
    return result;
  }
  function peerPid({ clientPort, serverPort, ipv6 }: CliPeer) {
    // TCP_TABLE_OWNER_PID_CONNECTIONS. Both endpoints must match the accepted loopback socket.
    const rows = tcpRows(ipv6 ? 23 : 2, 4);
    if (!rows) return null;
    const loopback = Buffer.from(ipv6 ? "00000000000000000000000000000001" : "7f000001", "hex");
    let pid: number | null = null;
    for (let i = 0; i < rows.count; i++) {
      const offset = 4 + i * rows.stride;
      const row = rows.table.subarray(offset, offset + rows.stride);
      const local = ipv6 ? 0 : 4,
        remote = ipv6 ? 24 : 12;
      if (
        row.readUInt32LE(ipv6 ? 48 : 0) !== 5 ||
        row.readUInt16BE(ipv6 ? 20 : 8) !== clientPort ||
        row.readUInt16BE(ipv6 ? 44 : 16) !== serverPort ||
        !row.subarray(local, local + loopback.length).equals(loopback) ||
        !row.subarray(remote, remote + loopback.length).equals(loopback)
      )
        continue;
      if (pid !== null) return null;
      pid = row.readUInt32LE(rows.stride - 4);
    }
    return pid;
  }
  function acquire(pid: number, terminate: boolean) {
    if (!Number.isInteger(pid) || pid <= 0 || pid > 0xffffffff) return null;
    // SYNCHRONIZE | PROCESS_QUERY_INFORMATION | VM_READ, plus TERMINATE only for a close.
    const h = load({
      library: kernel,
      funcName: "OpenProcess",
      retType: D.BigInt,
      paramsType: [D.U32, D.I32, D.U32],
      paramsValue: [0x100410 | (terminate ? 1 : 0), 0, pid],
    }) as bigint;
    if (!h) return null;
    const times = () => {
      const start = Buffer.alloc(8),
        exit = Buffer.alloc(8),
        user = Buffer.alloc(8),
        sys = Buffer.alloc(8);
      if (!call(kernel, "GetProcessTimes", h, start, exit, sys, user)) return null;
      return {
        created: start.readBigUInt64LE(),
        exit: exit.readBigUInt64LE(),
        cpu: user.readBigUInt64LE() + sys.readBigUInt64LE(),
      };
    };
    const info = Buffer.alloc(48);
    function basic() {
      return call(nt, "NtQueryInformationProcess", h, 0, info, 48, Buffer.alloc(4)) === 0;
    }
    function read(address: bigint, size: number) {
      const b = Buffer.alloc(size),
        n = Buffer.alloc(8);
      return address &&
        call(kernel, "ReadProcessMemory", h, address, b, BigInt(size), n) &&
        n.readBigUInt64LE() === BigInt(size)
        ? b
        : null;
    }
    // Compare only adapter-provided thread identity. No command line or environment strings leave this handle.
    function mark(proof: Proof | null) {
      const { required, forbidden } = markers[proof?.agent ?? "codex"];
      if (!basic()) return false;
      const params = read(info.readBigUInt64LE(8) + 32n, 8);
      if (!params) return false;
      const env = read(params.readBigUInt64LE() + 128n, 8),
        size = read(params.readBigUInt64LE() + 1008n, 8)?.readBigUInt64LE();
      if (!env || !size || size > 4194304n) return false;
      const b = read(env.readBigUInt64LE(), Number(size));
      if (!b) return false;
      try {
        const found = new Set<string>();
        for (let i = 0, start = 0, eq = -1; i + 1 < b.length; i += 2) {
          const ch = b.readUInt16LE(i);
          if (ch === 61 && eq < 0) eq = i;
          if (ch) continue;
          if (start === i)
            return proof === null ? found.size === 0 : found.size === required.length;
          if (eq > start) {
            const name = b.toString("utf16le", start, eq).toUpperCase();
            if (forbidden.includes(name)) return false;
            if (required.includes(name)) {
              if (!proof || found.has(name) || eq + 2 === i) return false;
              const expected =
                name === "CODEX_THREAD_ID" || name === "CLAUDE_CODE_SESSION_ID"
                  ? proof.mark
                  : name === "CLAUDE_PID"
                    ? String(proof.rootPid)
                    : name === "T3CODE_THREAD_ID"
                      ? proof.thread
                      : undefined;
              if (
                expected !== undefined &&
                !b.subarray(eq + 2, i).equals(Buffer.from(expected, "utf16le"))
              )
                return false;
              found.add(name);
            }
          }
          start = i + 2;
          eq = -1;
        }
        return false;
      } finally {
        b.fill(0);
      }
    }
    const alive = () => call(kernel, "WaitForSingleObject", h, 0) === 258;
    return {
      pid,
      /** The whole line the process was started with, or null when it cannot be read. */
      commandLine() {
        // x64 RTL_USER_PROCESS_PARAMETERS.CommandLine.
        if (!basic()) return null;
        const params = read(info.readBigUInt64LE(8) + 32n, 8);
        if (!params) return null;
        const line = read(params.readBigUInt64LE() + 112n, 16);
        const size = line?.readUInt16LE() ?? 0;
        if (!line || !size || size % 2 || size > line.readUInt16LE(2)) return null;
        const bytes = read(line.readBigUInt64LE(8), size);
        return bytes?.toString("utf16le") ?? null;
      },
      matchesPid: (expected: number) => call(kernel, "GetProcessId", h) === expected,
      mark,
      alive,
      times,
      inspect() {
        const t = times(),
          image = Buffer.alloc(65536),
          chars = Buffer.alloc(4),
          mem = Buffer.alloc(80);
        chars.writeUInt32LE(image.length / 2);
        if (!t || !basic() || !call(kernel, "QueryFullProcessImageNameW", h, 0, image, chars))
          return null;
        const name = NodePath.win32
          .basename(image.toString("utf16le", 0, chars.readUInt32LE() * 2))
          .trim();
        if (!name) return null;
        mem.writeUInt32LE(mem.length);
        const memoryBytes = call(kernel, "K32GetProcessMemoryInfo", h, mem, mem.length)
          ? Number(mem.readBigUInt64LE(16))
          : null;
        return {
          ...t,
          pid,
          ppid: Number(info.readBigUInt64LE(40)),
          name,
          memoryBytes,
          startTimeMs: Number(t.created / 10000n) - 11644473600000,
        };
      },
      // Neither a private console nor a process group is recorded by AgentScope. A break can hit neighbours.
      end: () => terminate && call(kernel, "TerminateProcess", h, 1) !== 0,
      close: () => {
        call(kernel, "CloseHandle", h);
      },
    };
  }
  return {
    acquire,
    release,
    peerPid,
    listeners: () => {
      try {
        return listeners();
      } catch {
        return null;
      }
    },
  };
}
export type Native = ReturnType<typeof nativeWindows>;
export type Handle = NonNullable<ReturnType<Native["acquire"]>>;
export type Row = NonNullable<ReturnType<Handle["inspect"]>>;
