// @effect-diagnostics nodeBuiltinImport:off - Windows regression test invokes powershell.exe to validate the generated watchdog matcher.
import * as NodeChildProcess from "node:child_process";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it, vi } from "@effect/vitest";

import {
  buildWindowsUpdateRecoveryWatchdogScript,
  detectPollutedWindowsTempDir,
  resolveCleanWindowsTempDir,
  sanitizeWindowsUpdaterTempEnv,
  spawnWindowsUpdateRecoveryWatchdog,
} from "./windowsUpdaterResilience.ts";

describe("windowsUpdaterResilience", () => {
  it("resolves clean Windows Temp directory from LOCALAPPDATA or USERPROFILE", () => {
    expect(
      resolveCleanWindowsTempDir({
        LOCALAPPDATA: "C:\\Users\\agent\\AppData\\Local",
      }),
    ).toBe("C:\\Users\\agent\\AppData\\Local\\Temp");

    expect(
      resolveCleanWindowsTempDir({
        USERPROFILE: "C:\\Users\\agent",
      }),
    ).toBe("C:\\Users\\agent\\AppData\\Local\\Temp");

    expect(resolveCleanWindowsTempDir({})).toBeUndefined();
  });

  it("detects TEMP or TMP pointing inside .t3 projects or worktrees", () => {
    expect(
      detectPollutedWindowsTempDir({
        LOCALAPPDATA: "C:\\Users\\agent\\AppData\\Local",
        TEMP: "C:\\Users\\agent\\.t3\\projects\\sayledger\\.tmp\\android-toolchain\\temp",
        TMP: "C:\\Users\\agent\\AppData\\Local\\Temp",
      }),
    ).toEqual({
      variable: "TEMP",
      value: "C:\\Users\\agent\\.t3\\projects\\sayledger\\.tmp\\android-toolchain\\temp",
      recommended: "C:\\Users\\agent\\AppData\\Local\\Temp",
    });

    expect(
      detectPollutedWindowsTempDir({
        LOCALAPPDATA: "C:\\Users\\agent\\AppData\\Local",
        TEMP: "C:\\Users\\agent\\AppData\\Local\\Temp",
        TMP: "C:\\Users\\agent\\.t3\\worktrees\\t3\\foo\\tmp",
      }),
    ).toEqual({
      variable: "TMP",
      value: "C:\\Users\\agent\\.t3\\worktrees\\t3\\foo\\tmp",
      recommended: "C:\\Users\\agent\\AppData\\Local\\Temp",
    });

    expect(
      detectPollutedWindowsTempDir({
        LOCALAPPDATA: "C:\\Users\\agent\\AppData\\Local",
        TEMP: "C:\\Users\\agent\\AppData\\Local\\Temp",
        TMP: "C:\\Users\\agent\\AppData\\Local\\Temp",
      }),
    ).toBeUndefined();
  });

  it("sanitizes TEMP and TMP to LOCALAPPDATA\\Temp before quitAndInstall", () => {
    const env: NodeJS.ProcessEnv = {
      LOCALAPPDATA: "C:\\Users\\agent\\AppData\\Local",
      TEMP: "C:\\Users\\agent\\.t3\\projects\\sayledger\\.tmp\\temp",
      TMP: "C:\\Users\\agent\\.t3\\projects\\sayledger\\.tmp\\temp",
    };
    const ensureDir = vi.fn();

    const result = sanitizeWindowsUpdaterTempEnv(env, ensureDir);
    expect(result).toEqual({
      applied: true,
      tempDir: "C:\\Users\\agent\\AppData\\Local\\Temp",
      previousTemp: "C:\\Users\\agent\\.t3\\projects\\sayledger\\.tmp\\temp",
      previousTmp: "C:\\Users\\agent\\.t3\\projects\\sayledger\\.tmp\\temp",
    });
    expect(ensureDir).toHaveBeenCalledWith("C:\\Users\\agent\\AppData\\Local\\Temp");
    expect(env.TEMP).toBe("C:\\Users\\agent\\AppData\\Local\\Temp");
    expect(env.TMP).toBe("C:\\Users\\agent\\AppData\\Local\\Temp");
  });

  it("spawns a detached hidden recovery watchdog only for packaged Windows executables", () => {
    const on = vi.fn();
    const unref = vi.fn();
    const spawn = vi.fn(() => ({ on, unref })) as unknown as Parameters<
      typeof spawnWindowsUpdateRecoveryWatchdog
    >[0] extends { spawn?: infer S }
      ? NonNullable<S>
      : never;

    expect(
      spawnWindowsUpdateRecoveryWatchdog({
        platform: "darwin",
        execPath: "/Applications/T3 Code Fork.app/Contents/MacOS/T3 Code Fork",
        spawn,
      }),
    ).toBe(false);

    expect(
      spawnWindowsUpdateRecoveryWatchdog({
        platform: "win32",
        execPath: "C:\\repo\\node_modules\\electron\\dist\\electron.exe",
        spawn,
      }),
    ).toBe(false);

    expect(
      spawnWindowsUpdateRecoveryWatchdog({
        platform: "win32",
        pid: 4242,
        execPath: "C:\\Users\\agent\\AppData\\Local\\Programs\\t3code\\T3 Code Fork.exe",
        installerPath:
          "C:\\Users\\agent\\AppData\\Local\\t3code-updater\\pending\\T3-Code-0.1.13-fork.7-x64.exe",
        env: {
          LOCALAPPDATA: "C:\\Users\\agent\\AppData\\Local",
          SystemRoot: "C:\\Windows",
          TEMP: "C:\\Users\\agent\\.t3\\projects\\bad\\temp",
        },
        timeoutSeconds: 120,
        spawn,
      }),
    ).toBe(true);

    expect(spawn).toHaveBeenCalledWith(
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-WindowStyle",
        "Hidden",
        "-EncodedCommand",
        Buffer.from(buildWindowsUpdateRecoveryWatchdogScript(), "utf16le").toString("base64"),
      ],
      expect.objectContaining({
        detached: true,
        windowsHide: true,
        stdio: "ignore",
        env: expect.objectContaining({
          TEMP: "C:\\Users\\agent\\AppData\\Local\\Temp",
          TMP: "C:\\Users\\agent\\AppData\\Local\\Temp",
          T3_WATCHDOG_OLD_PID: "4242",
          T3_WATCHDOG_EXE_PATH:
            "C:\\Users\\agent\\AppData\\Local\\Programs\\t3code\\T3 Code Fork.exe",
          T3_WATCHDOG_INSTALLER_PATH:
            "C:\\Users\\agent\\AppData\\Local\\t3code-updater\\pending\\T3-Code-0.1.13-fork.7-x64.exe",
          T3_WATCHDOG_TIMEOUT_SEC: "120",
        }),
      }),
    );
    expect(on).toHaveBeenCalledWith("error", expect.any(Function));
    expect(unref).toHaveBeenCalledTimes(1);

    const script = buildWindowsUpdateRecoveryWatchdogScript();
    expect(script).toContain("$_.ProcessId -ne $PID");
    expect(script).toContain("--type=");
    expect(script).toContain("SessionId");
    expect(script).not.toContain("--updated");
    expect(script).not.toContain("--force-run");
    expect(script).not.toContain("old-uninstaller");
    expect(script).not.toContain("Au_");
  });

  it.runIf(HostProcess.Platform.defaultValue() === "win32")(
    "retains observed installer descendants across polls and ignores unrelated NSIS helpers",
    () => {
      const full = buildWindowsUpdateRecoveryWatchdogScript();
      const fnBlock = full.split("$exitDeadline")[0] ?? "";
      const harness = [
        fnBlock,
        `$t1 = Get-Date '2026-12-02T12:00:00Z'`,
        `$t2 = Get-Date '2026-12-02T12:00:05Z'`,
        `$unrelated = @(`,
        `  [pscustomobject]@{ ProcessId = 200; ParentProcessId = 1; ExecutablePath = 'C:\\Apps\\Stable\\T3 Code.exe'; CreationDate = $t1 },`,
        `  [pscustomobject]@{ ProcessId = 201; ParentProcessId = 1; ExecutablePath = 'C:\\Other\\Temp\\Au_.exe'; CreationDate = $t1 },`,
        `  [pscustomobject]@{ ProcessId = 202; ParentProcessId = 1; ExecutablePath = 'C:\\Other\\Temp\\old-uninstaller.exe'; CreationDate = $t1 }`,
        `)`,
        `$r0 = @(Find-ActiveInstallers -Procs $unrelated)`,
        `$snap1 = $unrelated + @(`,
        `  [pscustomobject]@{ ProcessId = 300; ParentProcessId = 1; ExecutablePath = 'C:\\Temp\\custom-installer.exe'; CreationDate = $t1 },`,
        `  [pscustomobject]@{ ProcessId = 301; ParentProcessId = 300; ExecutablePath = 'C:\\Temp\\ns1\\old-uninstaller.exe'; CreationDate = $t1 },`,
        `  [pscustomobject]@{ ProcessId = 302; ParentProcessId = 301; ExecutablePath = 'C:\\Temp\\ns2\\Au_.exe'; CreationDate = $t1 }`,
        `)`,
        `$r1 = @(Find-ActiveInstallers -Procs $snap1)`,
        `$snap2 = $unrelated + @(`,
        `  [pscustomobject]@{ ProcessId = 301; ParentProcessId = 300; ExecutablePath = 'C:\\Temp\\ns1\\old-uninstaller.exe'; CreationDate = $t1 },`,
        `  [pscustomobject]@{ ProcessId = 302; ParentProcessId = 301; ExecutablePath = 'C:\\Temp\\ns2\\Au_.exe'; CreationDate = $t1 }`,
        `)`,
        `$r2 = @(Find-ActiveInstallers -Procs $snap2)`,
        `$snap3 = $unrelated + @(`,
        `  [pscustomobject]@{ ProcessId = 301; ParentProcessId = 1; ExecutablePath = 'C:\\Other\\Reused.exe'; CreationDate = $t2 }`,
        `)`,
        `$r3 = @(Find-ActiveInstallers -Procs $snap3)`,
        `@{`,
        `  r0 = @($r0 | ForEach-Object { $_.ProcessId })`,
        `  r1 = @($r1 | ForEach-Object { $_.ProcessId })`,
        `  r2 = @($r2 | ForEach-Object { $_.ProcessId })`,
        `  r3 = @($r3 | ForEach-Object { $_.ProcessId })`,
        `} | ConvertTo-Json -Compress`,
      ].join("\n");
      const encoded = Buffer.from(harness, "utf16le").toString("base64");
      const raw = NodeChildProcess.execFileSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            T3_WATCHDOG_OLD_PID: "100",
            T3_WATCHDOG_EXE_PATH: "C:\\Apps\\Fork\\T3 Code Fork.exe",
            T3_WATCHDOG_INSTALLER_PATH: "C:\\Temp\\custom-installer.exe",
            T3_WATCHDOG_TIMEOUT_SEC: "180",
          },
        },
      ).trim();
      expect(JSON.parse(raw)).toEqual({
        r0: [],
        r1: [300, 301, 302],
        r2: [301, 302],
        r3: [],
      });
    },
  );
});
