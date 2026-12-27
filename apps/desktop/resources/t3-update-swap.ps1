$ErrorActionPreference = 'Continue'
$inst = $env:T3CODE_INSTALL_DIR
$exe = $env:T3CODE_APP_EXE
$logDir = if ($env:T3CODE_LOG_DIR) { $env:T3CODE_LOG_DIR } else { $env:TEMP }
if (-not $inst) { exit 2 }
$inst = $inst.TrimEnd('\')
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
Set-Location -LiteralPath $logDir
$log = Join-Path $logDir 'nsis-install.log'

function Write-SwapLog {
  param([string]$Message)
  Add-Content -LiteralPath $log -Value ((Get-Date -Format 'o') + ' ' + $Message) -ErrorAction SilentlyContinue
}

Write-SwapLog ('begin swap inst=' + $inst)

$prefix = $inst + '\'
$skip = [Collections.Generic.HashSet[int]]::new()
$self = $null

function Find-InstallProcesses {
  param([switch]$IncludeProtected)
  $snapshot = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,ExecutablePath,CommandLine -ErrorAction Stop)
  $byId = @{}
  foreach ($p in $snapshot) { $byId[[int]$p.ProcessId] = $p }
  $current = $byId[$PID]
  if (-not $current) { throw 'Updater missing from process snapshot' }
  $script:self = $current
  while ($current) {
    [void]$skip.Add([int]$current.ProcessId)
    $parent = $byId[[int]$current.ParentProcessId]
    if (-not $parent -or $parent.ProcessId -eq $current.ProcessId -or $parent.CreationDate -gt $current.CreationDate) { break }
    $current = $parent
  }

  # An installed parent can launch a user's editor. Only accept an external runtime
  # when its script operand is the packaged server entry, never a later argument.
  $entry = [regex]::Escape($prefix + 'resources\server.asar\apps\server\dist\bin.mjs')
  $scriptArg = if ($prefix -match '\s') { '"' + $entry + '"' } else { '"?' + $entry + '"?' }
  $server = '^(?:"[^"]+"|\S+)\s+' + $scriptArg + '(?:\s|$)'
  foreach ($p in $snapshot) {
    if (-not $IncludeProtected -and $skip.Contains([int]$p.ProcessId)) { continue }
    if (-not $p.ExecutablePath) { continue }
    if ($p.ExecutablePath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
      $p
      continue
    }
    $parent = $byId[[int]$p.ParentProcessId]
    if ($parent -and $parent.ExecutablePath -and $parent.CreationDate -le $p.CreationDate -and
        $parent.ExecutablePath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) -and
        [IO.Path]::GetFileName($p.ExecutablePath) -eq 'node.exe' -and $p.CommandLine -match $server) { $p }
  }
}
$rollback = if ($env:T3CODE_ROLLBACK_DIR) { $env:T3CODE_ROLLBACK_DIR } else { $inst + '.t3-rollback-' + ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) }
$moved = $false
$lastErr = ''
$timer = [Diagnostics.Stopwatch]::StartNew()
$delay = 200
while ($true) {
  try {
    foreach ($p in Find-InstallProcesses) {
      $live = Get-Process -Id $p.ProcessId -ErrorAction SilentlyContinue
      if (-not $live) { continue }
      try {
        # Pin the process handle and check CIM's microsecond timestamp before terminating it.
        $null = $live.Handle
        if ([Math]::Abs(($live.StartTime - $p.CreationDate).Ticks) -ge 10) { continue }
        $live.Kill()
        Write-SwapLog ('stop pid=' + $p.ProcessId + ' exe=' + $p.ExecutablePath)
      } catch {
        Write-SwapLog ('stop_failed pid=' + $p.ProcessId + ' err=' + $_.Exception.Message)
      } finally { $live.Dispose() }
    }
  } catch {
    Write-SwapLog ('process_query_error err=' + $_.Exception.Message)
    exit 2
  }
  try {
    [System.IO.Directory]::Move($inst, $rollback)
    $moved = $true
    break
  } catch {
    $lastErr = $_.Exception.Message
    if ($timer.Elapsed.TotalSeconds -ge 15) { break }
    Start-Sleep -Milliseconds $delay
    $delay = [Math]::Min(1500, $delay * 2)
  }
}

if ($moved) {
  Write-SwapLog ('moved_ok rollback=' + $rollback)
  # Arm a detached rollback guard for the incoming installer PID so even an older pre-existing
  # watchdog (which only checks $inst\$exe) gets the previous installation restored if the
  # installer crashes or is killed before committing extraction.
  if ($env:T3CODE_SKIP_ROLLBACK_GUARD -ne '1' -and $self -and $self.ParentProcessId -gt 1) {
    $guardScript = @'
$ErrorActionPreference = 'SilentlyContinue'
$parentPid = [int]$env:T3_GUARD_PARENT_PID
$instDir = $env:T3_GUARD_INST_DIR
$rbDir = $env:T3_GUARD_ROLLBACK_DIR
$exeName = $env:T3_GUARD_EXE_NAME
$logFile = $env:T3_GUARD_LOG_FILE
while (Get-Process -Id $parentPid -ErrorAction SilentlyContinue) { Start-Sleep -Milliseconds 500 }
if (-not (Test-Path -LiteralPath $rbDir)) { exit 0 }
$committed = (Test-Path -LiteralPath (Join-Path $instDir '.t3-install-committed')) -and (Test-Path -LiteralPath (Join-Path $instDir $exeName)) -and (Test-Path -LiteralPath (Join-Path $instDir 'resources\app.asar')) -and (Test-Path -LiteralPath (Join-Path $instDir 'resources\server.asar'))
if (-not $committed) {
  Add-Content -LiteralPath $logFile -Value ((Get-Date -Format 'o') + ' guard_restoring rollback=' + $rbDir) -ErrorAction SilentlyContinue
  if (Test-Path -LiteralPath $instDir) { Remove-Item -LiteralPath $instDir -Recurse -Force -ErrorAction SilentlyContinue }
  [System.IO.Directory]::Move($rbDir, $instDir)
}
'@
    $encodedGuard = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($guardScript))
    $env:T3_GUARD_PARENT_PID = [string]$self.ParentProcessId
    $env:T3_GUARD_INST_DIR = $inst
    $env:T3_GUARD_ROLLBACK_DIR = $rollback
    $env:T3_GUARD_EXE_NAME = $exe
    $env:T3_GUARD_LOG_FILE = $log
    $guardProc = Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') -ArgumentList @('-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', $encodedGuard) -WorkingDirectory $logDir -WindowStyle Hidden -PassThru -ErrorAction SilentlyContinue
    if (-not $guardProc) {
      Write-SwapLog ('guard_start_failed restoring rollback=' + $rollback)
      try { [System.IO.Directory]::Move($rollback, $inst) } catch {}
      exit 2
    }
  }
  [Console]::Write($rollback)
  exit 0
}

try {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class T3RestartManager {
  [StructLayout(LayoutKind.Sequential)]
  public struct RM_UNIQUE_PROCESS {
    public int dwProcessId;
    public System.Runtime.InteropServices.ComTypes.FILETIME ProcessStartTime;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct RM_PROCESS_INFO {
    public RM_UNIQUE_PROCESS Process;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)]
    public string strAppName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)]
    public string strServiceShortName;
    public int ApplicationType;
    public uint AppStatus;
    public uint TSSessionId;
    [MarshalAs(UnmanagedType.Bool)]
    public bool bRestartable;
  }

  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
  public static extern int RmStartSession(out uint pSessionHandle, int dwSessionFlags, StringBuilder strSessionKey);

  [DllImport("rstrtmgr.dll")]
  public static extern int RmEndSession(uint pSessionHandle);

  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
  public static extern int RmRegisterResources(
    uint pSessionHandle,
    uint nFiles,
    string[] rgsFilenames,
    uint nApplications,
    RM_UNIQUE_PROCESS[] rgApplications,
    uint nServices,
    string[] rgsServiceNames
  );

  [DllImport("rstrtmgr.dll")]
  public static extern int RmGetList(
    uint dwSessionHandle,
    out uint pnProcInfoNeeded,
    ref uint pnProcInfo,
    [In, Out] RM_PROCESS_INFO[] rgAffectedApps,
    ref uint lpdwRebootReasons
  );
}
'@ -ErrorAction Stop

  $handle = [uint32]0
  $sessionKey = New-Object System.Text.StringBuilder 64
  if ([T3RestartManager]::RmStartSession([ref]$handle, 0, $sessionKey) -eq 0) {
    try {
      $candidates = @()
      if ($exe) { $candidates += (Join-Path $inst $exe) }
      $candidates += (Join-Path $inst 'resources\app.asar')
      $candidates += (Join-Path $inst 'resources\server.asar')
      $candidates += (Join-Path $inst 'resources\resource-monitor\t3-resource-monitor.exe')
      $candidates += @(Get-ChildItem -LiteralPath $inst -File | Where-Object { $_.Extension -in '.dll','.node' } | Select-Object -First 64 -ExpandProperty FullName)
      foreach ($unpacked in Get-ChildItem -LiteralPath (Join-Path $inst 'resources') -Directory -Filter '*.asar.unpacked') {
        if ($candidates.Count -ge 128) { break }
        $candidates += @(Get-ChildItem -LiteralPath $unpacked.FullName -File -Recurse | Where-Object { $_.Extension -in '.dll','.node' } | Select-Object -First (128 - $candidates.Count) -ExpandProperty FullName)
      }
      $targets = [string[]]@($candidates | Where-Object { Test-Path -LiteralPath $_ })
      if ($targets.Length -gt 0 -and [T3RestartManager]::RmRegisterResources($handle, [uint32]$targets.Length, $targets, 0, $null, 0, $null) -eq 0) {
        $needed = [uint32]0
        $count = [uint32]0
        $rebootReasons = [uint32]0
        $rc = [T3RestartManager]::RmGetList($handle, [ref]$needed, [ref]$count, $null, [ref]$rebootReasons)
        if ($rc -eq 234 -and $needed -gt 0) {
          $apps = New-Object T3RestartManager+RM_PROCESS_INFO[] $needed
          $count = $needed
          if ([T3RestartManager]::RmGetList($handle, [ref]$needed, [ref]$count, $apps, [ref]$rebootReasons) -eq 0) {
            for ($k = 0; $k -lt $count; $k++) {
              Write-SwapLog ('rm_blocker pid=' + $apps[$k].Process.dwProcessId + ' app=' + $apps[$k].strAppName)
            }
          }
        }
      }
    } finally {
      [T3RestartManager]::RmEndSession($handle) | Out-Null
    }
  }
} catch {
  Write-SwapLog ('rm_query_error err=' + $_.Exception.Message)
}

try {
  foreach ($p in Find-InstallProcesses -IncludeProtected) {
    Write-SwapLog ('still_running pid=' + $p.ProcessId + ' exe=' + $p.ExecutablePath)
  }
} catch { Write-SwapLog ('process_query_error err=' + $_.Exception.Message) }

Write-SwapLog ('move_failed err=' + $lastErr)
exit 2
