// @effect-diagnostics nodeBuiltinImport:off - Windows process tree cleanup uses child_process directly at the OS boundary.
import * as NodeChildProcess from "node:child_process";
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
    for (const pid of getLivePids()) {
      killWindowsProcessTreeSync(pid);
    }
  };
  process.once("exit", onExit);
  return () => {
    process.off("exit", onExit);
  };
}
