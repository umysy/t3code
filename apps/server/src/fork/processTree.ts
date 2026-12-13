// oxlint-disable effecttsgo/node-builtin-import -- Windows process tree cleanup uses child_process directly at the OS boundary.
import * as NodeChildProcess from "node:child_process";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";

const TASKKILL_SYNC_TIMEOUT_MS = 3_000;
const REAP_QUERY_TIMEOUT_MS = 5_000;

function isValidPid(pid: number): boolean {
  return Number.isSafeInteger(pid) && pid > 1;
}

/**
 * Synchronously ends a Windows process and its live descendants with `taskkill /T /F`.
 * Used during pool/server shutdown where async worker messages can no longer run.
 */
export function killWindowsProcessTreeSync(pid: number): void {
  if (!isValidPid(pid)) return;
  try {
    NodeChildProcess.execFileSync(
      windowsSystem32Path(process.env, "taskkill.exe"),
      ["/pid", String(pid), "/T", "/F"],
      {
        stdio: "ignore",
        windowsHide: true,
        timeout: TASKKILL_SYNC_TIMEOUT_MS,
      },
    );
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
}

/** Verifies that a live Windows PID still belongs to this T3 home's pinned `agent-device` daemon before force-killing. */
export function isWindowsAgentDeviceDaemonPidSync(pid: number, daemonPackageRoot: string): boolean {
  if (
    HostProcess.Platform.defaultValue() !== "win32" ||
    !isValidPid(pid) ||
    !daemonPackageRoot.trim()
  ) {
    return false;
  }
  try {
    const stdout = NodeChildProcess.execFileSync(
      windowsSystem32Path(process.env, "WindowsPowerShell\\v1.0\\powershell.exe"),
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `(Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" -ErrorAction SilentlyContinue).CommandLine`,
      ],
      {
        encoding: "utf8",
        windowsHide: true,
        timeout: REAP_QUERY_TIMEOUT_MS,
      },
    );
    const lower = stdout.toLowerCase();
    const normalizedRoot = daemonPackageRoot.trim().toLowerCase();
    return (
      lower.includes("agent-device") &&
      lower.includes("daemon") &&
      (lower.includes(normalizedRoot) || lower.includes(normalizedRoot.replaceAll("\\", "/")))
    );
  } catch {
    return false;
  }
}

export function parseWindowsChildPids(stdout: string, excludePid: number): ReadonlyArray<number> {
  const pids = new Set<number>();
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!/^\d+$/.test(trimmed)) continue;
    const pid = Number(trimmed);
    if (isValidPid(pid) && pid !== excludePid && pid !== process.pid) {
      pids.add(pid);
    }
  }
  return [...pids];
}

/**
 * When a Windows CLI process exits on its own, `taskkill /pid <cli> /T` can no longer find the
 * exited parent, so detached grandchildren would survive. Query any still-running processes whose
 * ParentProcessId equals the exited parent and kill each of their trees.
 */
export function reapWindowsDirectChildren(
  parentPid: number,
  killChildTree: (childPid: number) => void,
  onDone?: () => void,
): void {
  if (!isValidPid(parentPid)) {
    onDone?.();
    return;
  }
  const command = `Get-CimInstance Win32_Process -Filter "ParentProcessId = ${parentPid}" | Select-Object -ExpandProperty ProcessId`;
  try {
    const child = NodeChildProcess.execFile(
      windowsSystem32Path(process.env, "WindowsPowerShell\\v1.0\\powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-Command", command],
      {
        windowsHide: true,
        timeout: REAP_QUERY_TIMEOUT_MS,
      },
      (error, stdout) => {
        try {
          if (error || !stdout) return;
          for (const descendantPid of parseWindowsChildPids(stdout, parentPid)) {
            killChildTree(descendantPid);
          }
        } finally {
          onDone?.();
        }
      },
    );
    child.unref();
  } catch {
    onDone?.();
  }
}

/**
 * Ensures any Windows processes spawned through the shared pool are tree-killed if the server
 * exits without explicitly stopping every child first.
 */
export function registerWindowsExitTreeCleanup(
  getLivePids: () => ReadonlyArray<number>,
): () => void {
  const onExit = () => {
    closeWindowsJobBroker();
    for (const pid of getLivePids()) {
      killWindowsProcessTreeSync(pid);
    }
  };
  process.once("exit", onExit);
  return () => {
    process.off("exit", onExit);
  };
}

const JOB_BROKER_SCRIPT = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  "Add-Type -TypeDefinition @'",
  "using System;",
  "using System.Collections.Generic;",
  "using System.Runtime.InteropServices;",
  "public static class T3WinJob {",
  "  [StructLayout(LayoutKind.Sequential)]",
  "  public struct JOBOBJECT_BASIC_LIMIT_INFORMATION {",
  "    public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit;",
  "    public uint LimitFlags; public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize;",
  "    public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass;",
  "  }",
  "  [StructLayout(LayoutKind.Sequential)]",
  "  public struct IO_COUNTERS {",
  "    public ulong ReadOperationCount; public ulong WriteOperationCount; public ulong OtherOperationCount;",
  "    public ulong ReadTransferCount; public ulong WriteTransferCount; public ulong OtherTransferCount;",
  "  }",
  "  [StructLayout(LayoutKind.Sequential)]",
  "  public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {",
  "    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;",
  "    public IO_COUNTERS IoInfo;",
  "    public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit;",
  "    public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed;",
  "  }",
  '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr CreateJobObjectW(IntPtr attr, string name);',
  '  [DllImport("kernel32.dll")] public static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, uint len);',
  '  [DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);',
  '  [DllImport("kernel32.dll")] public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr proc);',
  '  [DllImport("kernel32.dll")] public static extern bool TerminateJobObject(IntPtr job, uint exitCode);',
  '  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr handle);',
  "  private static readonly Dictionary<string, IntPtr> Jobs = new Dictionary<string, IntPtr>();",
  "  public static bool Assign(string id, int pid) {",
  "    IntPtr job;",
  "    if (!Jobs.TryGetValue(id, out job)) {",
  "      job = CreateJobObjectW(IntPtr.Zero, null);",
  "      if (job == IntPtr.Zero) return false;",
  "      var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();",
  "      info.BasicLimitInformation.LimitFlags = 0x2000;", // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
  "      if (!SetInformationJobObject(job, 9, ref info, (uint)Marshal.SizeOf(info))) { CloseHandle(job); return false; }",
  "      Jobs[id] = job;",
  "    }",
  "    var proc = OpenProcess(0x0100 | 0x0001 | 0x0400, false, pid);", // PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_QUERY_INFORMATION
  "    if (proc == IntPtr.Zero) return false;",
  "    try { return AssignProcessToJobObject(job, proc); } finally { CloseHandle(proc); }",
  "  }",
  "  public static void Terminate(string id) {",
  "    IntPtr job;",
  "    if (!Jobs.TryGetValue(id, out job)) return;",
  "    Jobs.Remove(id);",
  "    TerminateJobObject(job, 1);",
  "    CloseHandle(job);",
  "  }",
  "}",
  "'@",
  "while ($null -ne ($line = [Console]::In.ReadLine())) {",
  "  $parts = $line.Split(' ')",
  "  if ($parts.Length -eq 4 -and $parts[0] -eq 'ASSIGN') {",
  "    $ok = [T3WinJob]::Assign($parts[2], [int]$parts[3])",
  "    [Console]::Out.WriteLine($parts[1] + ' ' + $(if ($ok) { '1' } else { '0' }))",
  "    [Console]::Out.Flush()",
  "  } elseif ($parts.Length -eq 3 -and $parts[0] -eq 'TERMINATE') {",
  "    [T3WinJob]::Terminate($parts[2])",
  "    [Console]::Out.WriteLine($parts[1] + ' 1')",
  "    [Console]::Out.Flush()",
  "  }",
  "}",
].join("\n");

let jobBroker: NodeChildProcess.ChildProcess | undefined;
let jobBrokerSeq = 0;
let jobBrokerStdoutBuf = "";
const jobBrokerPending = new Map<string, (ok: boolean) => void>();

function flushJobBrokerPending(ok: boolean): void {
  for (const resolve of jobBrokerPending.values()) {
    resolve(ok);
  }
  jobBrokerPending.clear();
}

function ensureWindowsJobBroker(): NodeChildProcess.ChildProcess | undefined {
  if (HostProcess.Platform.defaultValue() !== "win32") return undefined;
  if (jobBroker && jobBroker.exitCode === null && !jobBroker.killed && jobBroker.stdin?.writable) {
    return jobBroker;
  }
  try {
    const encoded = Buffer.from(JOB_BROKER_SCRIPT, "utf16le").toString("base64");
    const child = NodeChildProcess.spawn(
      windowsSystem32Path(process.env, "WindowsPowerShell\\v1.0\\powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encoded],
      {
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      },
    );
    jobBrokerStdoutBuf = "";
    child.stdin?.on("error", () => {});
    child.stdout?.on("error", () => {});
    (child.stdin as { unref?: () => void } | null)?.unref?.();
    (child.stdout as { unref?: () => void } | null)?.unref?.();
    child.stdout?.on("data", (chunk: Buffer) => {
      jobBrokerStdoutBuf += chunk.toString("utf8");
      let idx: number;
      while ((idx = jobBrokerStdoutBuf.indexOf("\n")) !== -1) {
        const line = jobBrokerStdoutBuf.slice(0, idx).trim();
        jobBrokerStdoutBuf = jobBrokerStdoutBuf.slice(idx + 1);
        const [reqId, flag] = line.split(" ");
        if (!reqId) continue;
        const cb = jobBrokerPending.get(reqId);
        if (cb) {
          jobBrokerPending.delete(reqId);
          cb(flag === "1");
        }
      }
    });
    child.on("error", () => {
      if (jobBroker === child) jobBroker = undefined;
      flushJobBrokerPending(false);
    });
    child.on("exit", () => {
      if (jobBroker === child) jobBroker = undefined;
      flushJobBrokerPending(false);
    });
    child.unref();
    jobBroker = child;
    return child;
  } catch {
    return undefined;
  }
}

/**
 * Assigns a spawned Windows process to a kernel Job Object configured with
 * `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`. Descendants created after assignment stay in the job even
 * if intermediate parents exit; `reapWindowsDirectChildren` remains as a fallback for anything
 * spawned before post-spawn assignment completes.
 */
export function assignWindowsProcessToJob(
  jobId: string,
  pid: number,
  onDone?: (assigned: boolean) => void,
): boolean {
  if (
    HostProcess.Platform.defaultValue() !== "win32" ||
    !isValidPid(pid) ||
    !jobId ||
    /\s/.test(jobId)
  ) {
    onDone?.(false);
    return false;
  }
  const broker = ensureWindowsJobBroker();
  if (!broker?.stdin?.writable) {
    onDone?.(false);
    return false;
  }
  const reqId = String(++jobBrokerSeq);
  if (onDone) jobBrokerPending.set(reqId, onDone);
  try {
    broker.stdin.write(`ASSIGN ${reqId} ${jobId} ${pid}\n`);
    return true;
  } catch {
    jobBrokerPending.delete(reqId);
    onDone?.(false);
    return false;
  }
}

export function terminateWindowsJob(jobId: string, onDone?: () => void): void {
  if (HostProcess.Platform.defaultValue() !== "win32" || !jobId || /\s/.test(jobId)) {
    onDone?.();
    return;
  }
  if (!jobBroker?.stdin?.writable) {
    onDone?.();
    return;
  }
  const reqId = String(++jobBrokerSeq);
  if (onDone) jobBrokerPending.set(reqId, () => onDone());
  try {
    jobBroker.stdin.write(`TERMINATE ${reqId} ${jobId}\n`);
  } catch {
    jobBrokerPending.delete(reqId);
    onDone?.();
  }
}

export function closeWindowsJobBroker(): void {
  if (!jobBroker) return;
  const current = jobBroker;
  jobBroker = undefined;
  flushJobBrokerPending(false);
  try {
    current.stdin?.end();
  } catch {}
  try {
    current.kill();
  } catch {}
}
