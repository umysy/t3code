// oxlint-disable effecttsgo/node-builtin-import -- Real processes, pipes and files are what the launcher is about.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  makeDevDeskLauncher,
  type DevDeskFiles,
  type DevDeskLauncherHost,
  type SpawnDevDesk,
} from "./DevDeskLauncher.ts";

const overview = { version: 1, target: { kind: "overview" } };
const project = {
  version: 1,
  target: { kind: "project", environmentId: "env-1", projectId: "0b.c_d" },
};
const PROGRAM = "C:\\Users\\me\\AppData\\Local\\DevDesk\\devdesk-desktop.exe";
const INSTALLED = { version: 1, program: PROGRAM, launch: { min: 1, max: 1 } };

const openDevDesk = (message: unknown, host: DevDeskLauncherHost) =>
  makeDevDeskLauncher(host).open(message, new AbortController().signal);
const devDeskStatus = (recordPath: string) =>
  makeDevDeskLauncher({ recordPath, env: {}, spawn: NodeChildProcess.spawn }).status();

let directory: string;
let started: Array<{ program: string; args: ReadonlyArray<string>; cwd: unknown; env: unknown }>;

beforeEach(() => {
  directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "devdesk-launcher-"));
  started = [];
});
afterEach(() => NodeFS.rmSync(directory, { recursive: true, force: true }));

/** A real process and a real pipe stand in for DevDesk; `script` is what it does. */
function host(script: string, record: unknown = INSTALLED, timeoutMs = 20_000) {
  const recordPath = NodePath.join(directory, "install.json");
  if (record !== null) {
    NodeFS.writeFileSync(recordPath, typeof record === "string" ? record : JSON.stringify(record));
  }
  const spawn: SpawnDevDesk = (program, args, options) => {
    started.push({ program, args, cwd: options.cwd, env: options.env });
    return NodeChildProcess.spawn(process.execPath, ["-e", script], {
      ...options,
      cwd: NodeOS.tmpdir(),
      env: process.env,
    });
  };
  return {
    recordPath,
    env: {
      Path: "x",
      SYSTEMROOT: "C:\\Windows",
      "ProgramFiles(x86)": "C:\\Program Files (x86)",
      GITHUB_TOKEN: "secret",
      T3CODE_DEV_AUTH_TOKEN: "secret",
      ELECTRON_RUN_AS_NODE: "1",
      DEVDESK_TOKEN: "secret",
    },
    spawn,
    // The record is a real file. Its program is not, except where a test says so.
    files: {
      size: async (path) => (await NodeFS.promises.stat(path)).size,
      read: (path) => NodeFS.promises.readFile(path, "utf8"),
      isFile: async () => true,
    } satisfies DevDeskFiles,
    timeoutMs,
  };
}
const says = (result: string) =>
  `process.stdout.write(JSON.stringify({ version: 1, result: ${JSON.stringify(result)} }) + "\\n")`;

describe("opening DevDesk", () => {
  it("starts the installed program with one structured argument", async () => {
    expect(await openDevDesk(project, host(says("accepted")))).toBe("accepted");
    expect(started).toEqual([
      {
        program: PROGRAM,
        args: ["--open", JSON.stringify(project)],
        cwd: NodePath.win32.dirname(PROGRAM),
        env: {
          Path: "x",
          SYSTEMROOT: "C:\\Windows",
          "ProgramFiles(x86)": "C:\\Program Files (x86)",
        },
      },
    ]);
  });

  it("does not wait for the window to close", async () => {
    const closed = NodePath.join(directory, "closed");
    const stays = `${says("accepted")}; setTimeout(() => require("fs").writeFileSync(${JSON.stringify(closed)}, ""), 1500)`;
    expect(await openDevDesk(overview, host(stays))).toBe("accepted");
    expect(NodeFS.existsSync(closed)).toBe(false);
    // Nor does it take the window down.
    await expect.poll(() => NodeFS.existsSync(closed), { timeout: 10_000 }).toBe(true);
  });

  it.each([
    ["incompatible", says("incompatible")],
    ["unavailable", says("unavailable")],
    ["unavailable", says("invalid")],
    ["unavailable", says("something new")],
    ["unavailable", "process.stdout.write('hello\\n')"],
    ["unavailable", "process.exit(3)"],
    ["unavailable", "process.stdout.write('x'.repeat(100000))"],
  ])("answers %s for a program that runs %s", async (result, script) => {
    expect(await openDevDesk(overview, host(script))).toBe(result);
  });

  it("gives up on a program that never answers and leaves it running", async () => {
    const marker = NodePath.join(directory, "alive");
    const slow = `setTimeout(() => require("fs").writeFileSync(${JSON.stringify(marker)}, ""), 1500)`;
    expect(await openDevDesk(overview, host(slow, INSTALLED, 300))).toBe("unavailable");
    await expect.poll(() => NodeFS.existsSync(marker), { timeout: 10_000 }).toBe(true);
  });

  it("reports a program that is gone as not installed", async () => {
    const missing = host("");
    const spawn: SpawnDevDesk = (_program, args, options) =>
      NodeChildProcess.spawn(NodePath.join(directory, "gone.exe"), args, {
        ...options,
        cwd: NodeOS.tmpdir(),
      });
    expect(await openDevDesk(overview, { ...missing, spawn })).toBe("not-installed");
  });

  it("starts nothing without an install record", async () => {
    expect(await openDevDesk(overview, host(says("accepted"), null))).toBe("not-installed");
    expect(started).toEqual([]);
  });

  it.each([
    ["incompatible", { ...INSTALLED, version: 2 }],
    ["unavailable", { program: PROGRAM, launch: INSTALLED.launch }],
    ["unavailable", { ...INSTALLED, version: "1" }],
    ["incompatible", { ...INSTALLED, launch: { min: 2, max: 3 } }],
    ["unavailable", { ...INSTALLED, launch: undefined }],
    ["unavailable", "not json"],
    ["unavailable", " ".repeat(5000) + JSON.stringify(INSTALLED)],
    ["unavailable", { ...INSTALLED, program: "devdesk-desktop.exe" }],
    ["unavailable", { ...INSTALLED, program: "\\\\server\\share\\devdesk-desktop.exe" }],
    ["unavailable", { ...INSTALLED, program: "C:\\DevDesk\\..\\devdesk-desktop.exe" }],
    ["unavailable", { ...INSTALLED, program: "C:\\Windows\\System32\\calc.exe" }],
  ])("answers %s for the record %j and starts nothing", async (result, record) => {
    expect(await openDevDesk(overview, host(says("accepted"), record))).toBe(result);
    expect(started).toEqual([]);
  });

  it.each([
    ["ready", (record: typeof INSTALLED) => record],
    // A DevDesk that also answers newer apps.
    ["ready", (record: typeof INSTALLED) => ({ ...record, launch: { min: 1, max: 9 } })],
    // Newer than this app, then older than it.
    ["incompatible", (record: typeof INSTALLED) => ({ ...record, launch: { min: 2, max: 3 } })],
    ["incompatible", (record: typeof INSTALLED) => ({ ...record, launch: { min: 0, max: 0 } })],
    ["incompatible", (record: typeof INSTALLED) => ({ ...record, version: 2 })],
    ["not-installed", (record: typeof INSTALLED) => ({ ...record, program: PROGRAM })],
    ["not-installed", () => null],
    ["unavailable", () => "not json"],
  ])("knows without starting anything that DevDesk is %s", async (status, change) => {
    const program = NodePath.join(directory, "devdesk-desktop.exe");
    NodeFS.writeFileSync(program, "");
    const { recordPath } = host("", change({ ...INSTALLED, program }));
    expect(await devDeskStatus(recordPath)).toBe(status);
    expect(started).toEqual([]);
  });

  it("is ready again as soon as a matching DevDesk is back", async () => {
    const program = NodePath.join(directory, "devdesk-desktop.exe");
    NodeFS.writeFileSync(program, "");
    const { recordPath } = host("", { ...INSTALLED, program, launch: { min: 2, max: 2 } });
    expect(await devDeskStatus(recordPath)).toBe("incompatible");
    host("", { ...INSTALLED, program });
    expect(await devDeskStatus(recordPath)).toBe("ready");
  });

  it("reads a record written with a byte order mark", async () => {
    const record = `\uFEFF${JSON.stringify(INSTALLED)}`;
    expect(await openDevDesk(overview, host(says("accepted"), record))).toBe("accepted");
  });

  const target = project.target;
  it.each([
    ["incompatible", { ...overview, version: 2 }],
    ["unavailable", undefined],
    ["unavailable", null],
    ["unavailable", "overview"],
    ["unavailable", { target: overview.target }],
    ["unavailable", { version: 1 }],
    ["unavailable", { ...overview, program: "calc.exe" }],
    ["unavailable", { version: 1, target: { kind: "url", url: "https://example.org/" } }],
    ["unavailable", { version: 1, target: { kind: "overview", url: "https://example.org/" } }],
    ["unavailable", { version: 1, target: { kind: "project", projectId: "a" } }],
    ["unavailable", { version: 1, target: { ...target, projectId: "../a" } }],
    ["unavailable", { version: 1, target: { ...target, projectId: 'a" --inspect "' } }],
    ["unavailable", { version: 1, target: { ...target, projectId: "a\n" } }],
    ["unavailable", { version: 1, target: { ...target, projectId: "p".repeat(129) } }],
    ["unavailable", { version: 1, target: { ...target, environmentId: "e".repeat(65) } }],
    ["unavailable", { version: 1, target: { ...target, environmentId: "a.b" } }],
    ["unavailable", { ...overview, padding: "x".repeat(2000) }],
  ])("answers %s to the message %j and starts nothing", async (result, message) => {
    expect(await openDevDesk(message, host(says("accepted")))).toBe(result);
    expect(started).toEqual([]);
  });

  it("reports a program that its record names and that is not there, and starts nothing", async () => {
    const gone = host(says("accepted"));
    const files = { ...gone.files, isFile: () => Promise.reject(new Error("no such drive")) };
    expect(await openDevDesk(overview, { ...gone, files })).toBe("not-installed");
    expect(started).toEqual([]);
  });

  it("asks a slow drive once for callers at the same time, and afresh later", async () => {
    const slow = host(says("accepted"));
    const answers: Array<() => void> = [];
    const isFile = vi.fn(
      () => new Promise<boolean>((resolve) => answers.push(() => resolve(true))),
    );
    const launcher = makeDevDeskLauncher({ ...slow, files: { ...slow.files, isFile } });
    const signal = new AbortController().signal;
    const waiting = [launcher.status(), launcher.open(project, signal), launcher.status()];
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    answers[0]!();
    expect(await Promise.all(waiting)).toEqual(["ready", "accepted", "ready"]);
    expect(isFile).toHaveBeenCalledOnce();
    void launcher.status();
    await vi.waitFor(() => expect(isFile).toHaveBeenCalledTimes(2));
  });

  it("gives up on a drive that never answers, and starts nothing when it does later", async () => {
    const hangs = host(says("accepted"), INSTALLED, 50);
    let answer = (_: boolean) => {};
    const isFile = () => new Promise<boolean>((resolve) => (answer = resolve));
    const files = { ...hangs.files, isFile };
    const launcher = makeDevDeskLauncher({ ...hangs, files });
    expect(await launcher.open(overview, new AbortController().signal)).toBe("unavailable");
    const sameLookup = launcher.status();
    answer(true);
    expect(await sameLookup).toBe("ready");
    expect(started).toEqual([]);
  });

  it("ends the wait with the page that asked, and leaves DevDesk running", async () => {
    const marker = NodePath.join(directory, "alive");
    const slow = host(
      `setTimeout(() => require("fs").writeFileSync(${JSON.stringify(marker)}, ""), 1500)`,
    );
    let child: NodeChildProcess.ChildProcess | undefined;
    const spawn: SpawnDevDesk = (...args) => (child = slow.spawn(...args));
    const launcher = makeDevDeskLauncher({ ...slow, spawn });
    const page = new AbortController();
    const clear = vi.spyOn(globalThis, "clearTimeout");
    const waiting = launcher.open(overview, page.signal);
    const queued = launcher.open(project, page.signal);
    await vi.waitFor(() => expect(child?.pid).toBeDefined());
    clear.mockClear();
    page.abort();
    expect(await Promise.all([waiting, queued])).toEqual(["unavailable", "unavailable"]);
    expect(NodeFS.existsSync(marker)).toBe(false);
    expect(clear).toHaveBeenCalled();
    clear.mockRestore();
    expect(child?.stdout?.destroyed).toBe(true);
    expect(started).toHaveLength(1);
    // The page after a reload is not held up.
    const later = launcher.open(project, new AbortController().signal);
    await vi.waitFor(() => expect(started).toHaveLength(2));
    await expect.poll(() => NodeFS.existsSync(marker), { timeout: 10_000 }).toBe(true);
    await later;
  });

  it("starts one program at a time, and then only the last of the wishes made meanwhile", async () => {
    const release = NodePath.join(directory, "release");
    const both = host(
      `const wait = setInterval(() => { if (require("fs").existsSync(${JSON.stringify(release)})) { clearInterval(wait); ${says("accepted")} } }, 20)`,
    );
    const launcher = makeDevDeskLauncher(both);
    const signal = new AbortController().signal;
    const other = { version: 1, target: { ...project.target, projectId: "other" } };
    const waiting = [
      launcher.open(overview, signal),
      launcher.open(overview, signal),
      launcher.open(other, signal),
      launcher.open(overview, signal),
      launcher.open(project, signal),
    ];
    await vi.waitFor(() => expect(started).toHaveLength(1));
    await launcher.status();
    expect(started).toHaveLength(1);
    NodeFS.writeFileSync(release, "");
    expect(await Promise.all(waiting)).toEqual(Array(5).fill("accepted"));
    expect(started.map(({ args }) => args[1])).toEqual([
      JSON.stringify(overview),
      JSON.stringify(project),
    ]);
  });
});
