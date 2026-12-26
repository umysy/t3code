// oxlint-disable effecttsgo/node-builtin-import -- Windows updater preflight runs synchronously right before autoUpdater.quitAndInstall exits the process.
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

/**
 * How long an installer may write nothing before it counts as stuck, however long it takes in all.
 * As long as DesktopUpdates gives an install (INSTALL_APPLY_GRACE_MS): Defender can hold a file.
 */
const INSTALLER_STALL_SECONDS = 5 * 60;

export function buildWindowsUpdateRecoveryWatchdogScript(): string {
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$oldPid = [int]$env:T3_WATCHDOG_OLD_PID",
    "$exePath = $env:T3_WATCHDOG_EXE_PATH",
    "$installerPath = $env:T3_WATCHDOG_INSTALLER_PATH",
    "$stallSec = [int]$env:T3_WATCHDOG_STALL_SEC",
    "if (-not $exePath -or $stallSec -le 0) { exit 0 }",
    "$startedAt = Get-Date",
    "$sessionId = (Get-Process -Id $PID -ErrorAction SilentlyContinue).SessionId",
    "$instDir = [IO.Path]::GetDirectoryName($exePath)",
    "$logDir = if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 't3code-updater' } else { $env:TEMP }",
    "New-Item -ItemType Directory -Force -Path $logDir | Out-Null",
    "$logPath = Join-Path $logDir 'watchdog.log'",
    "function Write-WatchdogLog { param([string]$Msg) Add-Content -LiteralPath $logPath -Value ((Get-Date -Format 'o') + ' ' + $Msg) -ErrorAction SilentlyContinue }",
    "function Find-NewDesktopMain {",
    "  param([object[]]$Procs)",
    "  return $Procs | Where-Object {",
    "    $_.ProcessId -ne $oldPid -and",
    "    $_.ProcessId -ne $PID -and",
    "    $_.ExecutablePath -and",
    "    $_.ExecutablePath.Equals($exePath, [StringComparison]::OrdinalIgnoreCase) -and",
    "    ($null -eq $sessionId -or $_.SessionId -eq $sessionId) -and",
    "    ($null -eq $_.CreationDate -or $_.CreationDate -ge $startedAt.AddSeconds(-2)) -and",
    "    (-not $_.CommandLine -or ($_.CommandLine -notmatch '--type=' -and $_.CommandLine -notmatch 'bin\\.mjs' -and $_.CommandLine -notmatch 'daemon\\.js' -and $_.CommandLine -notmatch 'agent-device' -and $_.CommandLine -notmatch 'acp-mcp-call' -and $_.CommandLine -notmatch 'SpawnWorker'))",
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
    // The rollback guard is a PowerShell that polls until the installer ends, so it is no progress.
    "function Measure-InstallerIo {",
    "  param([object[]]$Installers)",
    "  $io = [double]0",
    "  foreach ($i in $Installers) { if ($i.Name -ne 'powershell.exe') { $io += [double]$i.ReadTransferCount + [double]$i.WriteTransferCount } }",
    "  return $io",
    "}",
    // An app that has not quit after this long is still there to use, so there is nothing to rescue.
    "$exitWatch = [System.Diagnostics.Stopwatch]::StartNew()",
    "$exited = $false",
    "while ($true) {",
    "  if (-not (Get-Process -Id $oldPid -ErrorAction SilentlyContinue)) { $exited = $true; break }",
    "  if ($exitWatch.Elapsed.TotalSeconds -ge 180) { break }",
    "  if ($exitWatch.Elapsed.TotalSeconds -ge 120) {",
    "    $procsWhileQuitting = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)",
    "    if (@(Find-ActiveInstallers -Procs $procsWhileQuitting).Count -eq 0) { break }",
    "  }",
    "  Start-Sleep -Seconds 1",
    "}",
    "if (-not $exited) { exit 0 }",
    "$stallWatch = [System.Diagnostics.Stopwatch]::StartNew()",
    "$lastIo = -1",
    "$idleTicks = 0",
    "$timedOutWithInstaller = $false",
    "while ($true) {",
    "  Start-Sleep -Seconds 5",
    "  $procs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)",
    "  if (Find-NewDesktopMain -Procs $procs) { exit 0 }",
    "  $installers = @(Find-ActiveInstallers -Procs $procs)",
    "  if ($installers.Count -eq 0) {",
    "    $idleTicks++",
    "    if ($idleTicks -ge 2) { break }",
    "    continue",
    "  }",
    "  $idleTicks = 0",
    "  $io = Measure-InstallerIo -Installers $installers",
    "  if ($io -ne $lastIo) {",
    "    $lastIo = $io",
    "    $stallWatch.Restart()",
    "    continue",
    "  }",
    "  if ($stallWatch.Elapsed.TotalSeconds -lt $stallSec) { continue }",
    "  $timedOutWithInstaller = $true",
    "  Write-WatchdogLog ('killing stalled installers=' + (($installers | ForEach-Object { $_.ProcessId }) -join ','))",
    "  foreach ($inst in $installers) { Stop-Process -Id $inst.ProcessId -Force -ErrorAction SilentlyContinue }",
    "  for ($w = 0; $w -lt 15; $w++) {",
    "    Start-Sleep -Seconds 1",
    "    $checkProcs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)",
    "    if (@(Find-ActiveInstallers -Procs $checkProcs).Count -eq 0) { break }",
    "  }",
    "  break",
    "}",
    "$finalProcs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)",
    "if (-not (Find-NewDesktopMain -Procs $finalProcs) -and @(Find-ActiveInstallers -Procs $finalProcs).Count -eq 0) {",
    "  $asarPath = if ($instDir) { Join-Path $instDir 'resources\\app.asar' } else { '' }",
    "  $serverAsarPath = if ($instDir) { Join-Path $instDir 'resources\\server.asar' } else { '' }",
    "  $commitMarker = if ($instDir) { Join-Path $instDir '.t3-install-committed' } else { '' }",
    "  $needsRollback = (-not (Test-Path -LiteralPath $exePath)) -or ($asarPath -and (-not (Test-Path -LiteralPath $asarPath))) -or ($serverAsarPath -and (-not (Test-Path -LiteralPath $serverAsarPath)))",
    "  if ($instDir) {",
    "    $parentDir = [IO.Path]::GetDirectoryName($instDir)",
    "    $baseName = [IO.Path]::GetFileName($instDir)",
    "    $rollback = Get-ChildItem -LiteralPath $parentDir -Directory -Filter ($baseName + '.t3-rollback-*') -ErrorAction SilentlyContinue | Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 1",
    "    if ($rollback -and ($needsRollback -or ($commitMarker -and (-not (Test-Path -LiteralPath $commitMarker))))) {",
    "      Write-WatchdogLog ('restoring_rollback from=' + $rollback.FullName)",
    "      if (Test-Path -LiteralPath $instDir) { Remove-Item -LiteralPath $instDir -Recurse -Force -ErrorAction SilentlyContinue }",
    "      [System.IO.Directory]::Move($rollback.FullName, $instDir)",
    "    }",
    "  }",
    "  if (Test-Path -LiteralPath $exePath) {",
    "    Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue",
    "    Write-WatchdogLog ('relaunching exe=' + $exePath + ' timedOut=' + $timedOutWithInstaller)",
    "    Start-Process -FilePath $exePath -WorkingDirectory $logDir",
    "  }",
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
  readonly stallSeconds?: number;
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
        cwd: cleanTemp ?? systemRoot,
        detached: true,
        windowsHide: true,
        stdio: "ignore",
        env: {
          ...baseEnv,
          T3_WATCHDOG_OLD_PID: String(options?.pid ?? process.pid),
          T3_WATCHDOG_EXE_PATH: execPath,
          ...(options?.installerPath ? { T3_WATCHDOG_INSTALLER_PATH: options.installerPath } : {}),
          T3_WATCHDOG_STALL_SEC: String(options?.stallSeconds ?? INSTALLER_STALL_SECONDS),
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
