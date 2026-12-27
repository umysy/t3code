// oxlint-disable effecttsgo/node-builtin-import -- Windows process tree cleanup uses child_process directly at the OS boundary.
import * as NodeChildProcess from "node:child_process";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import { windowsKillJob, type WindowsKillJob } from "../process/windowsJob.ts";

/** This blocks a server that is shutting down, which gets five seconds before it is killed. */
const TASKKILL_SYNC_TIMEOUT_MS = 3_000;
/** A query that fails leaves orphans running, which does no harm beyond their memory. */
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
export function isWindowsAgentDeviceDaemonPidSync(
  pid: number,
  daemonPackageRoot: string,
  stateDir: string,
): boolean {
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
      lower
        .replaceAll("\\", "/")
        .match(/"[^"]*"|[^\s]+/gu)
        ?.some(
          (arg) =>
            arg.replaceAll('"', "").replace(/^--state-dir=/u, "") ===
            stateDir.toLowerCase().replaceAll("\\", "/"),
        ) === true &&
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

/** The clock that Windows stamps process creation with, in epoch milliseconds. */
// oxlint-disable-next-line effecttsgo/global-date -- the spawn pool runs outside Effect and compares this with the system's own timestamps
export const systemTime = () => Date.now();

/** A process that ended, with when it ran in epoch milliseconds. */
interface EndedProcess {
  readonly pid: number;
  readonly startedAt: number;
  readonly endedAt: number;
}

/**
 * When a Windows CLI process exits on its own, `taskkill /pid <cli> /T` can no longer find the
 * exited parent, so detached grandchildren would survive. Query any still-running processes whose
 * ParentProcessId equals the exited parent and kill each of their trees. Windows reuses process
 * ids, so one that started before or after the parent ran belongs to another program.
 */
export function reapWindowsDirectChildren(
  { pid: parentPid, startedAt, endedAt }: EndedProcess,
  killChildTree: (childPid: number) => void,
  onDone?: () => void,
): void {
  if (!isValidPid(parentPid)) {
    onDone?.();
    return;
  }
  const command = `Get-CimInstance Win32_Process -Filter "ParentProcessId = ${parentPid}" | Where-Object { $created = ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds(); $created -ge ${startedAt} -and $created -le ${endedAt} } | Select-Object -ExpandProperty ProcessId`;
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
    const fallback = getLivePids();
    closeWindowsJobBroker();
    for (const pid of fallback) {
      killWindowsProcessTreeSync(pid);
    }
  };
  process.once("exit", onExit);
  return () => {
    process.off("exit", onExit);
  };
}

const nativeWindowsJobs = new Map<string, WindowsKillJob>();

/**
 * Assigns a spawned Windows process to a kernel Job Object configured with
 * `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` via the native `windowsJob.ts` FFI layer.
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
  const existing = nativeWindowsJobs.get(jobId);
  if (existing !== undefined) {
    onDone?.(true);
    return true;
  }
  const job = windowsKillJob(pid);
  if (job === undefined) {
    onDone?.(false);
    return false;
  }
  nativeWindowsJobs.set(jobId, job);
  onDone?.(true);
  return true;
}

export function terminateWindowsJob(jobId: string, onDone?: () => void): void {
  if (HostProcess.Platform.defaultValue() !== "win32" || !jobId || /\s/.test(jobId)) {
    onDone?.();
    return;
  }
  const job = nativeWindowsJobs.get(jobId);
  nativeWindowsJobs.delete(jobId);
  job?.stop();
  onDone?.();
}

export function closeWindowsJobBroker(): void {
  for (const job of nativeWindowsJobs.values()) {
    job.stop();
  }
  nativeWindowsJobs.clear();
}

let nextSpawnJob = 0;

export class WindowsSpawnTree {
  readonly #jobId = `spawn-${++nextSpawnJob}`;
  readonly #startedAt = systemTime();
  #assigned = false;
  #finished = false;
  #pending = false;
  #afterExit: (() => void) | undefined;
  readonly #reap: typeof reapWindowsDirectChildren;

  constructor(reap = reapWindowsDirectChildren) {
    this.#reap = reap;
  }

  attach(pid: number) {
    this.#assigned = assignWindowsProcessToJob(this.#jobId, pid);
  }

  get needsFallback() {
    return !this.#assigned && !this.#finished;
  }

  stop() {
    if (this.#finished || this.#pending) return true;
    if (!this.#assigned) {
      this.#pending = true;
      return false;
    }
    this.#finished = true;
    terminateWindowsJob(this.#jobId);
    return true;
  }

  fallbackFinished(killed: boolean) {
    this.#pending = false;
    if (killed) this.#finished = true;
    this.#afterExit?.();
    this.#afterExit = undefined;
  }

  exited(pid: number, kill: (pid: number) => void) {
    if (this.#assigned) {
      this.stop();
      return;
    }
    if (this.#finished) return;
    const endedAt = systemTime();
    const finish = () => {
      if (this.#finished) return;
      this.#finished = true;
      this.#reap({ pid, startedAt: this.#startedAt, endedAt }, kill);
    };
    if (this.#pending) this.#afterExit = finish;
    else finish();
  }
}
