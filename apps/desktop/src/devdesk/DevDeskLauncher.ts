// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- DevDesk must outlive this call, and Effect's spawner ends a child with its scope.
import type * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type { DevDeskOpenResult, DevDeskStatus } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { LAUNCH_VERSION } from "./channel.ts";

const RECORD_VERSION = 1;
const ANSWER_VERSION = 1;
const MAX_MESSAGE = 1024;
const MAX_RECORD = 4096;
const MAX_ANSWER = 1024;
/** DevDesk itself gives up after 20 s. */
const ANSWER_TIMEOUT_MS = 25_000;
const PROGRAM_NAME = "devdesk-desktop.exe";

const Request = Schema.Struct({
  version: Schema.Literal(LAUNCH_VERSION),
  target: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("overview") }),
    Schema.Struct({
      kind: Schema.Literal("project"),
      environmentId: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,64}$/)),
      projectId: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9._-]{1,128}$/)),
    }),
  ]),
});
type Request = typeof Request.Type;
const decodeRequest = Schema.decodeUnknownOption(Request, { onExcessProperty: "error" });

/**
 * What a Windows program, WebView2 and the way back to T3 need. This app's environment can hold
 * tokens of the user, so nothing else goes along.
 */
const KEPT_VARIABLES = new Set(
  [
    "SystemRoot",
    "SystemDrive",
    "windir",
    "ComSpec",
    "OS",
    "Path",
    "PATHEXT",
    "TEMP",
    "TMP",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "USERNAME",
    "USERDOMAIN",
    "COMPUTERNAME",
    "APPDATA",
    "LOCALAPPDATA",
    "ProgramData",
    "ALLUSERSPROFILE",
    "PUBLIC",
    "SESSIONNAME",
    "ProgramFiles",
    "ProgramFiles(x86)",
    "ProgramW6432",
    "CommonProgramFiles",
    "CommonProgramFiles(x86)",
    "CommonProgramW6432",
    "PROCESSOR_ARCHITECTURE",
    "NUMBER_OF_PROCESSORS",
    "WEBVIEW2_USER_DATA_FOLDER",
    "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
    "DEVDESK_STARTUP_MARKS",
    "DEVDESK_TEST_HANDOFF",
  ].map((name) => name.toUpperCase()),
);

const isVersioned = Schema.is(Schema.Struct({ version: Schema.Number }));
// New fields may be added to version 1, so unknown ones are allowed here.
const decodeInstall = Schema.decodeUnknownOption(
  Schema.Struct({
    version: Schema.Literal(RECORD_VERSION),
    program: Schema.String,
    launch: Schema.Struct({ min: Schema.Number, max: Schema.Number }),
  }),
);
const decodeAnswer = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.Literal(ANSWER_VERSION),
      result: Schema.Literals(["accepted", "incompatible", "unavailable"]),
    }),
  ),
);

export type SpawnDevDesk = (
  program: string,
  args: ReadonlyArray<string>,
  options: NodeChildProcess.SpawnOptions,
) => NodeChildProcess.ChildProcess;

export interface DevDeskLauncherHost {
  readonly recordPath: string;
  readonly env: NodeJS.ProcessEnv;
  readonly spawn: SpawnDevDesk;
  readonly timeoutMs?: number;
  readonly files?: DevDeskFiles;
}

/** Only asynchronous reads: the drive of the record or the program can be slow, asleep or gone. */
export interface DevDeskFiles {
  readonly size: (path: string) => Promise<number>;
  readonly read: (path: string) => Promise<string>;
  readonly isFile: (path: string) => Promise<boolean>;
}

const nodeFiles: DevDeskFiles = {
  size: async (path) => (await NodeFSP.stat(path)).size,
  read: (path) => NodeFSP.readFile(path, "utf8"),
  isFile: async (path) => (await NodeFSP.stat(path)).isFile(),
};

export interface DevDeskLauncher {
  /**
   * Opens or raises the DevDesk window. Never rejects, and never stops a DevDesk that is slow.
   * `signal` ends the wait, not DevDesk.
   */
  readonly open: (message: unknown, signal: AbortSignal) => Promise<DevDeskOpenResult>;
  /** What `open` would find, without starting DevDesk. Read afresh, so an update shows at once. */
  readonly status: () => Promise<DevDeskStatus>;
}

/**
 * The only place that names the program. The DevDesk installer writes it for the current user:
 *
 *     {"version":1,"program":"C:\\...\\devdesk-desktop.exe","launch":{"min":1,"max":1}}
 */
export const devDeskRecordPath = (localAppData: string) =>
  NodePath.win32.join(localAppData, "DevDesk", "install.json");

export function makeDevDeskLauncher(host: DevDeskLauncherHost): DevDeskLauncher {
  let lookup: Promise<Install | Unusable> | undefined;
  // Callers at the same time share one lookup, so a drive that hangs holds one of them.
  const find = () =>
    (lookup ??= findInstall(host.recordPath, host.files ?? nodeFiles).finally(() => {
      lookup = undefined;
    }));

  let active: { readonly text: string; readonly result: Promise<DevDeskOpenResult> } | undefined;
  let next: (Wish & { readonly result: Promise<DevDeskOpenResult> }) | undefined;

  const run = (wish: Wish) => {
    const result = launch(wish, find, host).finally(() => {
      active = undefined;
    });
    active = { text: wish.text, result };
    return result;
  };

  return {
    open: (message, signal) => {
      const request = readRequest(message);
      if (typeof request === "string") return Promise.resolve(request);
      const text = JSON.stringify(request);
      // One start at a time. The last wish wins, and those it replaces share its answer.
      if (next !== undefined) {
        next.text = text;
        next.signal = signal;
        return next.result;
      }
      if (active === undefined) return run({ text, signal });
      if (active.text === text && !signal.aborted) return active.result;
      const wish: Wish = { text, signal };
      const result = active.result.then(() => {
        next = undefined;
        return run(wish);
      });
      next = Object.assign(wish, { result });
      return result;
    },
    status: async () => {
      const install = await find();
      return typeof install === "string" ? install : "ready";
    },
  };
}

interface Wish {
  /** The checked request, as DevDesk gets it. */
  text: string;
  signal: AbortSignal;
}

function readRequest(message: unknown): Request | DevDeskOpenResult {
  let size: number;
  try {
    size = JSON.stringify(message)?.length ?? 0;
  } catch {
    return "unavailable";
  }
  if (size > MAX_MESSAGE) return "unavailable";
  if (isVersioned(message) && message.version !== LAUNCH_VERSION) return "incompatible";
  return Option.getOrElse(decodeRequest(message), () => "unavailable" as const);
}

type Unusable = Exclude<DevDeskStatus, "ready">;
interface Install {
  readonly program: string;
}

async function findInstall(recordPath: string, files: DevDeskFiles): Promise<Install | Unusable> {
  let record: unknown;
  try {
    if ((await files.size(recordPath)) > MAX_RECORD) return "unavailable";
    record = JSON.parse((await files.read(recordPath)).replace(/^\uFEFF/, ""));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "not-installed" : "unavailable";
  }
  if (isVersioned(record) && record.version !== RECORD_VERSION) return "incompatible";
  const install = Option.getOrUndefined(decodeInstall(record));
  if (install === undefined || !isProgramPath(install.program)) return "unavailable";
  if (install.launch.min > LAUNCH_VERSION || install.launch.max < LAUNCH_VERSION)
    return "incompatible";
  const present = await files.isFile(install.program).catch(() => false);
  return present ? { program: install.program } : "not-installed";
}

// Any folder on a drive of this computer will do: whoever can rewrite the record in the user's own
// profile can already run programs as the user.
const isProgramPath = (program: string) =>
  /^[A-Za-z]:\\[^"<>|?*:]+$/.test(program) &&
  NodePath.win32.normalize(program) === program &&
  NodePath.win32.basename(program).toLowerCase() === PROGRAM_NAME;

/** Settles once, with everything of the wait given back: timer, listener and pipe. */
function launch(
  { text, signal }: Wish,
  find: () => Promise<Install | Unusable>,
  host: DevDeskLauncherHost,
): Promise<DevDeskOpenResult> {
  return new Promise((resolve) => {
    let child: NodeChildProcess.ChildProcess | undefined;
    let settled = false;
    const settle = (result: DevDeskOpenResult) => {
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", giveUp);
      child?.stdout?.destroy();
      resolve(result);
    };
    const giveUp = () => settle("unavailable");
    const timer = setTimeout(giveUp, host.timeoutMs ?? ANSWER_TIMEOUT_MS);
    if (signal.aborted) return giveUp();
    signal.addEventListener("abort", giveUp);
    void find().then((install) => {
      if (settled) return;
      if (typeof install === "string") return settle(install);
      try {
        child = start(install.program, text, host);
      } catch {
        return giveUp();
      }
      listen(child, settle);
    });
  });
}

function start(program: string, text: string, host: DevDeskLauncherHost) {
  const child = host.spawn(program, ["--open", text], {
    // Not this app's folder, which an update has to replace.
    cwd: NodePath.win32.dirname(program),
    env: Object.fromEntries(
      Object.entries(host.env).filter(([name]) => KEPT_VARIABLES.has(name.toUpperCase())),
    ),
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: false,
  });
  child.unref();
  return child;
}

function listen(child: NodeChildProcess.ChildProcess, settle: (result: DevDeskOpenResult) => void) {
  let answer = "";
  const read = () =>
    settle(
      Option.match(decodeAnswer(answer.split("\n", 1)[0]), {
        onNone: () => "unavailable" as const,
        onSome: ({ result }) => result,
      }),
    );
  child.on("error", (error: NodeJS.ErrnoException) =>
    settle(error.code === "ENOENT" ? "not-installed" : "unavailable"),
  );
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    answer += chunk;
    if (answer.includes("\n") || answer.length > MAX_ANSWER) read();
  });
  child.stdout?.on("error", () => settle("unavailable"));
  child.stdout?.on("end", () => {
    // A program that could not start ends its output before it reports the error.
    if (child.pid !== undefined) read();
  });
}
