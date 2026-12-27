import * as NodeChildProcess from "node:child_process";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
const spawnEmulator = NodeChildProcess.default.spawn;
const launches = new Map();
NodeChildProcess.default.spawn = function (command, ...args) {
  const executable =
    typeof command === "string" ? NodePath.basename(command).toLowerCase() : undefined;
  if (
    executable === "emulator" ||
    executable === "emulator.exe" ||
    executable === "emulator.cmd" ||
    executable === "emulator.bat"
  ) {
    const index = Array.isArray(args[0]) ? 1 : 0;
    if (executable !== "emulator.exe")
      args[index] = { ...args[index], detached: false, windowsHide: true };
    const flags = index === 1 ? args[0] : [];
    const avdIndex = flags.indexOf("-avd");
    const avd = avdIndex === -1 ? undefined : flags[avdIndex + 1];
    if (avd && !flags.includes("-read-only")) {
      if (launches.has(avd)) {
        throw new Error(
          "An emulator for this AVD is already running or starting. Check the device host before retrying.",
        );
      }
      const child = Reflect.apply(spawnEmulator, this, [command, ...args]);
      launches.set(avd, child);
      const release = () => {
        if (launches.get(avd) === child) launches.delete(avd);
      };
      child.once("exit", release);
      child.once("close", release);
      return child;
    }
  }
  return Reflect.apply(spawnEmulator, this, [command, ...args]);
};
NodeModule.syncBuiltinESMExports();
