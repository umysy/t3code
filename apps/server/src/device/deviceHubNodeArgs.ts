// expo-device-hub detaches emulators without hiding their Windows console. Closing that
// console terminates the emulator; keep the workaround scoped to the hub process.
const WINDOWS_EMULATOR_PRELOAD = `
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";
const spawn = childProcess.spawn;
const launches = new Map();
childProcess.spawn = function(command, ...args) {
  const executable = typeof command === "string" ? basename(command).toLowerCase() : undefined;
  if (executable === "emulator" || executable === "emulator.exe" || executable === "emulator.cmd" || executable === "emulator.bat") {
    const index = Array.isArray(args[0]) ? 1 : 0;
    args[index] = { ...args[index], detached: false, windowsHide: true };
    const flags = index === 1 ? args[0] : [];
    const avdIndex = flags.indexOf("-avd");
    const avd = avdIndex === -1 ? undefined : flags[avdIndex + 1];
    if (avd && !flags.includes("-read-only")) {
      if (launches.has(avd)) {
        throw new Error("An emulator for this AVD is already running or starting. Check the device host before retrying.");
      }
      const child = Reflect.apply(spawn, this, [command, ...args]);
      launches.set(avd, child);
      const release = () => {
        if (launches.get(avd) === child) launches.delete(avd);
      };
      child.once("exit", release);
      child.once("close", release);
      return child;
    }
  }
  return Reflect.apply(spawn, this, [command, ...args]);
};
syncBuiltinESMExports();
`;

export const deviceHubNodeArgs = (entryPath: string, platform: NodeJS.Platform): string[] =>
  platform === "win32"
    ? [
        "--import",
        `data:text/javascript,${encodeURIComponent(WINDOWS_EMULATOR_PRELOAD)}`,
        entryPath,
      ]
    : [entryPath];
