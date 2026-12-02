// @effect-diagnostics nodeBuiltinImport:off - Windows updater preflight runs synchronously right before autoUpdater.quitAndInstall exits the process.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";

const POLLUTED_TEMP_PATTERNS = [/[/\\]\.t3[/\\]projects[/\\]/i, /[/\\]\.t3[/\\]worktrees[/\\]/i];

export interface PollutedWindowsTempDir {
  readonly variable: "TEMP" | "TMP";
  readonly value: string;
  readonly recommended: string;
}

export interface SanitizedWindowsTempResult {
  readonly applied: boolean;
  readonly tempDir?: string;
  readonly previousTemp?: string;
  readonly previousTmp?: string;
}

export function resolveCleanWindowsTempDir(env: NodeJS.ProcessEnv): string | undefined {
  const localAppData = env.LOCALAPPDATA?.trim();
  if (localAppData) {
    return NodePath.win32.join(localAppData, "Temp");
  }
  const userProfile = env.USERPROFILE?.trim();
  if (userProfile) {
    return NodePath.win32.join(userProfile, "AppData", "Local", "Temp");
  }
  return undefined;
}

function isPollutedWindowsTempDir(value: string | undefined): boolean {
  const trimmed = value?.trim();
  if (!trimmed) return false;
  return POLLUTED_TEMP_PATTERNS.some((pattern) => pattern.test(trimmed));
}

export function detectPollutedWindowsTempDir(
  env: NodeJS.ProcessEnv,
): PollutedWindowsTempDir | undefined {
  const recommended = resolveCleanWindowsTempDir(env);
  if (!recommended) return undefined;
  for (const variable of ["TEMP", "TMP"] as const) {
    const value = env[variable]?.trim();
    if (value && isPollutedWindowsTempDir(value)) {
      return { variable, value, recommended };
    }
  }
  return undefined;
}

/**
 * Forces `TEMP` and `TMP` to `%LOCALAPPDATA%\Temp` before launching the Windows NSIS installer.
 * A polluted user `TEMP` (for example under `.t3\projects\...`) causes NSIS `old-uninstaller.exe`
 * to fail with exit code 2 after closing the running app.
 */
export function sanitizeWindowsUpdaterTempEnv(
  env: NodeJS.ProcessEnv,
  ensureDir: (dir: string) => void = (dir) => {
    NodeFS.mkdirSync(dir, { recursive: true });
  },
): SanitizedWindowsTempResult {
  const tempDir = resolveCleanWindowsTempDir(env);
  if (!tempDir) {
    return { applied: false };
  }
  try {
    ensureDir(tempDir);
  } catch {
    return { applied: false };
  }
  const previousTemp = env.TEMP;
  const previousTmp = env.TMP;
  env.TEMP = tempDir;
  env.TMP = tempDir;
  return {
    applied: true,
    tempDir,
    ...(previousTemp !== undefined ? { previousTemp } : {}),
    ...(previousTmp !== undefined ? { previousTmp } : {}),
  };
}

export function buildWindowsUpdateRecoveryWatchdogScript(): string {
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$oldPid = [int]$env:T3_WATCHDOG_OLD_PID",
    "$exePath = $env:T3_WATCHDOG_EXE_PATH",
    "$installerPath = $env:T3_WATCHDOG_INSTALLER_PATH",
    "$timeoutSec = [int]$env:T3_WATCHDOG_TIMEOUT_SEC",
    "if (-not $exePath -or $timeoutSec -le 0) { exit 0 }",
    "$startedAt = Get-Date",
    "$sessionId = (Get-Process -Id $PID -ErrorAction SilentlyContinue).SessionId",
    "function Find-NewDesktopMain {",
    "  param([object[]]$Procs)",
    "  return $Procs | Where-Object {",
    "    $_.ProcessId -ne $oldPid -and",
    "    $_.ProcessId -ne $PID -and",
    "    $_.ExecutablePath -and",
    "    $_.ExecutablePath.Equals($exePath, [StringComparison]::OrdinalIgnoreCase) -and",
    "    ($null -eq $sessionId -or $_.SessionId -eq $sessionId) -and",
    "    ($null -eq $_.CreationDate -or $_.CreationDate -ge $startedAt.AddSeconds(-2)) -and",
    "    (-not $_.CommandLine -or ($_.CommandLine -notmatch '--type=' -and $_.CommandLine -notmatch 'bin\\.mjs'))",
    "  } | Select-Object -First 1",
    "}",
    "$knownInstallerPids = @{}",
    "function Find-ActiveInstallers {",
    "  param([object[]]$Procs)",
    "  $roots = @($Procs | Where-Object {",
    "    $_.ProcessId -ne $PID -and",
    "    $_.ProcessId -ne $oldPid -and",
    "    $_.ExecutablePath -and",
    "    (-not $_.ExecutablePath.Equals($exePath, [StringComparison]::OrdinalIgnoreCase)) -and",
    "    (($installerPath -and $_.ExecutablePath.Equals($installerPath, [StringComparison]::OrdinalIgnoreCase)) -or",
    "     (-not $installerPath -and $_.ExecutablePath -match '\\\\T3-Code-[^\\\\]+\\.exe$') -or",
    "     ($knownInstallerPids.ContainsKey([int]$_.ProcessId) -and $knownInstallerPids[[int]$_.ProcessId] -eq $_.CreationDate))",
    "  })",
    "  if ($roots.Count -eq 0) {",
    "    $knownInstallerPids.Clear()",
    "    return @()",
    "  }",
    "  $tracked = [System.Collections.Generic.List[object]]::new()",
    "  $seen = [System.Collections.Generic.HashSet[int]]::new()",
    "  foreach ($r in $roots) { if ($seen.Add([int]$r.ProcessId)) { $tracked.Add($r) } }",
    "  $index = 0",
    "  while ($index -lt $tracked.Count) {",
    "    $parentId = [int]$tracked[$index].ProcessId",
    "    $index++",
    "    foreach ($p in $Procs) {",
    "      if ($p.ProcessId -ne $PID -and $p.ParentProcessId -eq $parentId -and $seen.Add([int]$p.ProcessId)) {",
    "        $tracked.Add($p)",
    "      }",
    "    }",
    "  }",
    "  $knownInstallerPids.Clear()",
    "  foreach ($t in $tracked) { $knownInstallerPids[[int]$t.ProcessId] = $t.CreationDate }",
    "  return @($tracked)",
    "}",
    "$exitDeadline = (Get-Date).AddSeconds(120)",
    "$exited = $false",
    "while ($true) {",
    "  if (-not (Get-Process -Id $oldPid -ErrorAction SilentlyContinue)) { $exited = $true; break }",
    "  if ((Get-Date) -ge $exitDeadline) {",
    "    $procsWhileQuitting = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)",
    "    if ((Find-ActiveInstallers -Procs $procsWhileQuitting).Count -eq 0) { break }",
    "  }",
    "  Start-Sleep -Seconds 1",
    "}",
    "if (-not $exited) { exit 0 }",
    "$deadline = (Get-Date).AddSeconds($timeoutSec)",
    "$idleTicks = 0",
    "while ($true) {",
    "  Start-Sleep -Seconds 5",
    "  $procs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)",
    "  if (Find-NewDesktopMain -Procs $procs) { exit 0 }",
    "  $installers = Find-ActiveInstallers -Procs $procs",
    "  if ($installers.Count -gt 0) {",
    "    $idleTicks = 0",
    "    continue",
    "  }",
    "  $idleTicks++",
    "  if ($idleTicks -ge 2 -or (Get-Date) -ge $deadline) { break }",
    "}",
    "$finalProcs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)",
    "if (-not (Find-NewDesktopMain -Procs $finalProcs) -and (Find-ActiveInstallers -Procs $finalProcs).Count -eq 0 -and (Test-Path -LiteralPath $exePath)) {",
    "  Start-Process -FilePath $exePath",
    "}",
  ].join("\n");
}

function isPackagedT3Executable(execPath: string): boolean {
  const baseName = NodePath.win32.basename(execPath).toLowerCase();
  return baseName.endsWith(".exe") && baseName !== "electron.exe" && baseName !== "node.exe";
}

/**
 * Spawns a detached Windows recovery watchdog before `autoUpdater.quitAndInstall`.
 * If the NSIS installer fails or stalls on an error dialog after closing the old app,
 * the watchdog relaunches the previous executable so remote hosts do not stay offline.
 */
export function spawnWindowsUpdateRecoveryWatchdog(options?: {
  readonly platform?: NodeJS.Platform;
  readonly pid?: number;
  readonly execPath?: string;
  readonly installerPath?: string | undefined;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutSeconds?: number;
  readonly spawn?: typeof NodeChildProcess.spawn;
}): boolean {
  const platform = options?.platform ?? HostProcess.Platform.defaultValue();
  if (platform !== "win32") return false;
  const execPath = options?.execPath ?? process.execPath;
  if (!isPackagedT3Executable(execPath)) return false;

  const baseEnv = { ...(options?.env ?? process.env) };
  const cleanTemp = resolveCleanWindowsTempDir(baseEnv);
  if (cleanTemp) {
    baseEnv.TEMP = cleanTemp;
    baseEnv.TMP = cleanTemp;
  }

  const systemRoot = baseEnv.SystemRoot || baseEnv.WINDIR || "C:\\Windows";
  const powershellExe = NodePath.win32.join(
    systemRoot,
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const spawnFn = options?.spawn ?? NodeChildProcess.spawn;

  try {
    const encodedScript = Buffer.from(
      buildWindowsUpdateRecoveryWatchdogScript(),
      "utf16le",
    ).toString("base64");
    const child = spawnFn(
      powershellExe,
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encodedScript],
      {
        detached: true,
        windowsHide: true,
        stdio: "ignore",
        env: {
          ...baseEnv,
          T3_WATCHDOG_OLD_PID: String(options?.pid ?? process.pid),
          T3_WATCHDOG_EXE_PATH: execPath,
          ...(options?.installerPath ? { T3_WATCHDOG_INSTALLER_PATH: options.installerPath } : {}),
          T3_WATCHDOG_TIMEOUT_SEC: String(options?.timeoutSeconds ?? 180),
        },
      },
    );
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}
