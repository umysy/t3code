// oxlint-disable effecttsgo/node-builtin-import -- Windows regression test invokes powershell.exe to validate the generated watchdog matcher.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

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
        stallSeconds: 120,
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
        cwd: "C:\\Users\\agent\\AppData\\Local\\Temp",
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
          T3_WATCHDOG_STALL_SEC: "120",
        }),
      }),
    );
    expect(on).toHaveBeenCalledWith("error", expect.any(Function));
    expect(unref).toHaveBeenCalledTimes(1);

    const script = buildWindowsUpdateRecoveryWatchdogScript();
    expect(script).toContain("$_.ProcessId -ne $PID");
    expect(script).toContain("--type=");
    expect(script).toContain("daemon\\.js");
    expect(script).toContain("agent-device");
    expect(script).toContain("[System.Diagnostics.Stopwatch]::StartNew()");
    expect(script).toContain("@(Find-ActiveInstallers -Procs $procs)");
    expect(script).toContain("killing stalled installers=");
    expect(script).toContain("restoring_rollback");
    expect(script).toContain("ELECTRON_RUN_AS_NODE");
    expect(script).toContain("SessionId");
    expect(script).not.toContain("--updated");
    expect(script).not.toContain("--force-run");
    expect(script).not.toContain("old-uninstaller");
    expect(script).not.toContain("Au_");
  });

  it.runIf(HostProcess.Platform.defaultValue() === "win32")(
    "retains observed installer descendants across polls (0, 1, and 2+) and ignores unrelated NSIS helpers",
    () => {
      const full = buildWindowsUpdateRecoveryWatchdogScript();
      const fnBlock = full.split("$exitWatch")[0] ?? "";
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
        `$lone = $unrelated + @(`,
        `  [pscustomobject]@{ ProcessId = 300; ParentProcessId = 1; ExecutablePath = 'C:\\Temp\\custom-installer.exe'; CreationDate = $t1 }`,
        `)`,
        `$rLone = @(Find-ActiveInstallers -Procs $lone)`,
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
        `  c0 = $r0.Count`,
        `  cLone = $rLone.Count`,
        `  r0 = @($r0 | ForEach-Object { $_.ProcessId })`,
        `  rLone = @($rLone | ForEach-Object { $_.ProcessId })`,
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
            T3_WATCHDOG_STALL_SEC: "180",
          },
        },
      ).trim();
      expect(JSON.parse(raw)).toEqual({
        c0: 0,
        cLone: 1,
        r0: [],
        rLone: [300],
        r1: [300, 301, 302],
        r2: [301, 302],
        r3: [],
      });
    },
  );

  it.runIf(HostProcess.Platform.defaultValue() === "win32")(
    "selects installed processes and owned server helpers without following editor arguments",
    () => {
      const source = NodeFS.readFileSync(
        NodePath.resolve(import.meta.dirname, "../../resources/t3-update-swap.ps1"),
        "utf8",
      );
      const harness = [
        "$ErrorActionPreference = 'Stop'",
        "$inst = 'C:\\Apps\\Test App'",
        "$entry = $inst + '\\resources\\server.asar\\apps\\server\\dist\\bin.mjs'",
        "function New-Row($id, $parent, $path, $line) {",
        "  [pscustomobject]@{ ProcessId=$id; ParentProcessId=$parent; ExecutablePath=$path; CommandLine=$line; CreationDate=$id }",
        "}",
        "function Get-CimInstance {",
        "  New-Row $PID 1 'powershell.exe' ''",
        "  New-Row 11 1 ($inst + '\\app.exe') ''",
        "  New-Row 13 11 ($inst + '\\app.exe') $entry",
        "  New-Row 15 13 ($inst + '\\resources\\monitor.exe') ''",
        "  New-Row 17 13 'C:\\bin\\node.exe' ('node \"' + $entry + '\" --bootstrap-fd 3')",
        "  New-Row 19 1 'editor.exe' ('editor \"' + $entry + '\"')",
        "  New-Row 21 19 'worker.exe' ''",
        "  New-Row 23 13 'C:\\bin\\node.exe' ('node -e code \"' + $entry + '\"')",
        "  New-Row 25 11 'editor.exe' $entry",
        "  New-Row 27 1 ($inst + '-other\\app.exe') ''",
        "}",
        source.slice(source.indexOf("$prefix ="), source.indexOf("$rollback =")),
        "@(Find-InstallProcesses | ForEach-Object { $_.ProcessId }) | ConvertTo-Json -Compress",
      ].join("\n");
      const raw = NodeChildProcess.execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-EncodedCommand",
          Buffer.from(harness, "utf16le").toString("base64"),
        ],
        { encoding: "utf8", windowsHide: true },
      );
      expect(JSON.parse(raw)).toEqual([11, 13, 15, 17]);
    },
  );

  it.runIf(HostProcess.Platform.defaultValue() === "win32")(
    "preserves a process merely referencing server.asar and the installer ancestors",
    () => {
      const scriptPath = NodePath.resolve(
        import.meta.dirname,
        "../../resources/t3-update-swap.ps1",
      );
      const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-swap-test-"));
      const instDir = NodePath.join(tmpRoot, "t3code");
      const logDir = NodePath.join(tmpRoot, "logs");
      const archive = NodePath.join(instDir, "resources", "server.asar");
      const helper = NodeChildProcess.spawn(
        process.execPath,
        ["-e", "setInterval(() => {}, 60000)", archive],
        {
          windowsHide: true,
          stdio: "ignore",
        },
      );
      try {
        NodeFS.mkdirSync(NodePath.join(instDir, "resources"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(instDir, "T3 Code Fork.exe"), "stub", "utf8");
        NodeFS.writeFileSync(NodePath.join(instDir, "resources", "app.asar"), "stub", "utf8");

        const result = NodeChildProcess.spawnSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "& powershell.exe -NoProfile -NonInteractive -EncodedCommand $env:T3_TEST_LAUNCHER; exit $LASTEXITCODE # " +
              archive,
          ],
          {
            encoding: "utf8",
            env: {
              ...process.env,
              T3_TEST_LAUNCHER: Buffer.from(
                "& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $env:T3_TEST_SCRIPT; exit $LASTEXITCODE",
                "utf16le",
              ).toString("base64"),
              T3_TEST_SCRIPT: scriptPath,
              T3CODE_INSTALL_DIR: instDir,
              T3CODE_APP_EXE: "T3 Code Fork.exe",
              T3CODE_LOG_DIR: logDir,
              T3CODE_SKIP_ROLLBACK_GUARD: "1",
              T3CODE_ROLLBACK_DIR: `${instDir}.t3-rollback-installer`,
            },
          },
        );
        expect(result.status).toBe(0);
        const rollbackDir = result.stdout.trim();
        expect(rollbackDir).toBe(`${instDir}.t3-rollback-installer`);
        expect(NodeFS.existsSync(instDir)).toBe(false);
        expect(NodeFS.existsSync(NodePath.join(rollbackDir, "T3 Code Fork.exe"))).toBe(true);
        expect(
          NodeFS.readFileSync(NodePath.join(logDir, "nsis-install.log"), "utf8"),
        ).not.toContain(`stop pid=${helper.pid} exe=`);

        // Also validate that the embedded rollback guard script parses cleanly in PowerShell 5.1.
        const swapSource = NodeFS.readFileSync(scriptPath, "utf8");
        const guardMatch = /\$guardScript = @'\r?\n([\s\S]*?)\r?\n'@/.exec(swapSource);
        expect(guardMatch?.[1]).toBeTruthy();
        const parseCheck = NodeChildProcess.spawnSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "$errs = $null; [System.Management.Automation.PSParser]::Tokenize($env:T3_TEST_GUARD, [ref]$errs) | Out-Null; if ($errs.Count -gt 0) { $errs | ForEach-Object { [Console]::Error.WriteLine($_.Message) }; exit 1 }",
          ],
          {
            encoding: "utf8",
            env: { ...process.env, T3_TEST_GUARD: guardMatch?.[1] ?? "" },
          },
        );
        expect(parseCheck.status).toBe(0);

        // Verify installer.nsh releases NSIS's own $INSTDIR CWD before running the swap script.
        const installerNsh = NodeFS.readFileSync(
          NodePath.resolve(import.meta.dirname, "../../resources/installer.nsh"),
          "utf8",
        );
        const beforeUninstall =
          /!macro customBeforeUninstallOldVersion([\s\S]*?)!macroend/.exec(installerNsh)?.[1] ?? "";
        const setOutPluginsIdx = beforeUninstall.indexOf('SetOutPath "$PLUGINSDIR"');
        const execSwapIdx = beforeUninstall.indexOf("nsExec::ExecToStack");
        expect(setOutPluginsIdx).toBeGreaterThan(-1);
        expect(execSwapIdx).toBeGreaterThan(setOutPluginsIdx);
        // On ARM64 the x86 installer must not run the emulated PowerShell, and a hang must time out.
        expect(beforeUninstall).toContain("Sysnative");
        expect(beforeUninstall).toMatch(/nsExec::ExecToStack \/TIMEOUT=\d+ '"\$t3SwapPowerShell"/);
        expect(beforeUninstall).toContain('Rename "$t3SwapTarget" "$INSTDIR"');
      } finally {
        helper.kill();
        NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
      }
    },
  );
});
