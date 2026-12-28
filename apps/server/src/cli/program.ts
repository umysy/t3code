import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { NonNegativeInt, PositiveInt } from "@t3tools/contracts/baseSchemas";
import type * as P from "@t3tools/contracts/programs";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as ServerConfig from "../config.ts";
import { key } from "../fork/programs/ports.ts";
import { actionText, size, time } from "../fork/programs/wording.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { baseDirFlag, resolveCliAuthConfig } from "./config.ts";
import type { ServerClient } from "./runningServer.ts";
import { jsonFlag, printJson } from "./thread.ts";

type Client = ServerClient["programs"];
type Snapshot = P.ProgramSnapshot & {
  projectNames: Readonly<Record<string, string>>;
  threadNames: Readonly<Record<string, string>>;
};
class ReadError extends Schema.TaggedError<ReadError>()("ProgramReadError", {
  message: Schema.String,
}) {
  override readonly [Runtime.errorReported] = false;
}
const isReadError = Schema.is(ReadError);
const failed = "Could not read programs from T3 Code. Check the server and retry.";
const clean = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ");
const title = (names: Readonly<Record<string, string>>, id: string) =>
  Object.hasOwn(names, id) ? (names[id] ?? id) : id;
/** A linked computer's thread is named by what it sent, never looked up here. */
const agent = (
  names: Readonly<Record<string, string>>,
  id: string,
  remote: P.ProgramRequest["remote"],
) => (remote ? remote.label + " · " + (remote.title || id) : title(names, id));
const groups = {
  "closing-soon": "Closing soon",
  "left-open": "Left open",
  kept: "Kept",
  "in-use": "In use",
  unknown: "Unknown",
  protected: "Needed by agents",
} satisfies Record<P.ProgramState, string>;
function age(now: string, start: string) {
  const minutes = Math.floor((Date.parse(now) - Date.parse(start)) / 60000);
  if (minutes < 0) return "unknown";
  return minutes < 60
    ? minutes + "m"
    : Math.floor(minutes / 60) + "h " + String(minutes % 60).padStart(2, "0") + "m";
}
const segments = new Intl.Segmenter();
function column(text: string, width: number) {
  let out = "",
    used = 0;
  for (const { segment } of segments.segment(clean(text))) {
    const cells =
      /[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}\p{Emoji_Presentation}！-～、-〿]/u.test(
        segment,
      )
        ? 2
        : 1;
    if (used + cells > width) break;
    out += segment;
    used += cells;
  }
  return out + " ".repeat(width - used);
}

function list(s: Snapshot, all: boolean) {
  const lines: string[] = [];
  if (s.requests.length) {
    lines.push("Waiting for your decision (" + s.requests.length + ")");
    for (const r of s.requests)
      lines.push(
        clean(
          "  " +
            r.program.pid +
            "   " +
            r.names.join(", ") +
            "   " +
            agent(s.threadNames, r.requestedBy, r.remote) +
            " asks to close: " +
            r.reason,
        ),
      );
    lines.push("Decide on the Factory page.");
  }
  if (s.unreadSessions)
    lines.push(
      s.unreadSessions +
        (s.unreadSessions === 1 ? " session" : " sessions") +
        " could not be read.",
    );
  if (!s.programs.length && !s.unreadSessions) lines.push("No programs left by agents.");
  const pidWidth = Math.max(4, ...s.programs.map((p) => String(p.id.pid).length));
  const width = process.stdout.columns || 100;
  const memoryWidth = Math.max(...s.programs.map((p) => size(p.memoryBytes).length), 6);
  const listeningWidth = s.programs.some((p) => p.listening === null) ? 17 : 9;
  const ageWidth = Math.max(7, ...s.programs.map((p) => age(s.sampledAt, p.startedAt).length));
  // Two leading spaces and five three-space gaps.
  const available = width - pidWidth - memoryWidth - listeningWidth - ageWidth - 17;
  const nameWidth = Math.min(16, Math.max(4, Math.floor(available / 3)));
  const ownerWidth = Math.max(0, available - nameWidth);
  for (const [state, label] of Object.entries(groups)) {
    const rows = s.programs.filter((p) => p.state === state);
    if (!rows.length) continue;
    if (state === "protected" && !all) {
      const known = rows.flatMap((p) => p.memoryBytes ?? []);
      const total = size(known.length ? known.reduce((n, bytes) => n + bytes, 0) : null);
      lines.push(
        label +
          ": " +
          rows.length +
          (rows.length === 1 ? " program, " : " programs, ") +
          (known.length && known.length < rows.length ? "at least " : "") +
          total +
          ". Show them with --all.",
      );
      continue;
    }
    lines.push(label + " (" + rows.length + ")");
    for (const p of rows) {
      const o = p.owner;
      const owner =
        o.kind === "unresolved"
          ? o.agent + " · unknown"
          : [
              o.projectId && title(s.projectNames, o.projectId),
              o.threadId ? title(s.threadNames, o.threadId) : o.agent,
            ]
              .filter(Boolean)
              .join(" · ");
      lines.push(
        [
          "  " + String(p.id.pid).padEnd(pidWidth),
          column(p.names.join(", ") || "unknown", nameWidth),
          column(owner, ownerWidth),
          age(s.sampledAt, p.startedAt).padStart(ageWidth),
          size(p.memoryBytes).padStart(memoryWidth),
          p.listening === null ? "listening unknown" : p.listening ? "listening" : "",
        ]
          .join("   ")
          .trimEnd(),
      );
    }
  }
  return lines.join("\n");
}

const resolveProgram = Effect.fn("cli.program.resolve")(function* (
  client: Client,
  s: Snapshot,
  value: string,
) {
  const [first, start] = value.split("@");
  const pid = Number(first);
  if (
    !/^[1-9]\d*(@\d+)?$/.test(value) ||
    !Number.isSafeInteger(pid) ||
    (start !== undefined && !Number.isSafeInteger(Number(start)))
  )
    return yield* new ReadError({
      message: "Use a pid or pid@startTimeMs from t3 program list --json.",
    });
  if (start !== undefined) return { pid, startTimeMs: Number(start) };
  if (s.coverage !== "ready") return yield* new ReadError({ message: failed });
  const matches = new Map<string, P.ProgramId>();
  for (const { id } of s.programs) if (id.pid === pid) matches.set(key(id), id);
  if (!matches.size) {
    let before: number | undefined;
    do {
      const page: P.ProgramLogResult = yield* client.log({
        headers: {},
        payload: { pid, ...(before === undefined ? {} : { before }) },
      });
      for (const { program } of page.entries) matches.set(key(program), program);
      const next = page.entries.at(-1)?.seq;
      if (next !== undefined && before !== undefined && next >= before)
        return yield* new ReadError({ message: failed });
      before = next;
    } while (before !== undefined);
  }
  if (matches.size > 1)
    return yield* new ReadError({
      message:
        "Several programs used this pid. Run t3 program log with one of: " +
        [...matches.keys()].join(", "),
    });
  const id = matches.values().next().value;
  if (!id)
    return yield* new ReadError({
      message: "No matching program. Check t3 program list --all or t3 program log.",
    });
  return id;
});

const common = { baseDir: baseDirFlag, json: jsonFlag };
type Flags = { baseDir: Option.Option<string>; json: boolean } & (
  | { all: boolean }
  | { program: Option.Option<string>; before: Option.Option<number>; limit: number }
);
const read = Effect.fn("cli.program.read")(function* (client: Client, flags: Flags) {
  const s = yield* client.snapshot({ headers: {} });
  if (s.coverage === "unsupported")
    return yield* new ReadError({
      message: "This server cannot inspect programs. Use T3 Code on Windows.",
    });
  if ("all" in flags) {
    if (s.coverage !== "ready")
      return yield* new ReadError({
        message: s.coverage === "starting" ? "T3 Code is starting. Retry shortly." : failed,
      });
    return yield* flags.json ? printJson(s) : Console.log(list(s, flags.all));
  }
  const program = Option.isSome(flags.program)
    ? yield* resolveProgram(client, s, flags.program.value)
    : undefined;
  const result = yield* client.log({
    headers: {},
    payload: {
      ...(program ? { program } : {}),
      ...(Option.isSome(flags.before) ? { before: flags.before.value } : {}),
    },
  });
  const entries = result.entries.slice(0, flags.limit);
  if (flags.json) return yield* printJson({ ...result, entries });
  const lines = entries.map((e) => {
    const who =
      e.actor.kind === "agent"
        ? "agent " + agent(result.threadNames, e.actor.threadId, e.actor.remote)
        : e.actor.kind;
    return clean(
      [
        time(e.at),
        key(e.program),
        e.names.join(", "),
        who,
        e.action.kind === "close" ? "close" : "",
        actionText(e.action, "t3 program list"),
      ]
        .filter(Boolean)
        .join("  "),
    );
  });
  const last = entries.at(-1);
  if (last && (result.entries.length > entries.length || result.entries.length === 100))
    lines.push(
      "More with t3 program log " +
        (program ? key(program) + " " : "") +
        "--before " +
        last.seq +
        " --limit " +
        flags.limit,
    );
  yield* Console.log(lines.join("\n") || "No matching records.");
});

const run = Effect.fn("cli.program.run")(
  function* (flags: Flags) {
    const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel, {
      quietLogs: true,
      prepareDirectories: false,
    });
    const state = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
    if (Option.isNone(state))
      return yield* new ReadError({
        message: "T3 Code is not running. Start T3 Code, then retry.",
      });
    const RunningServer = yield* Effect.promise(() => import("./runningServer.ts"));
    const EnvironmentAuth = yield* Effect.promise(() => import("../auth/EnvironmentAuth.ts"));
    yield* RunningServer.serverClient(state.value.origin, [AuthOrchestrationReadScope]).pipe(
      Effect.flatMap((client) => read(client.programs, flags)),
      Effect.timeout("30 seconds"),
      Effect.scoped,
      Effect.provide(
        EnvironmentAuth.layerRuntime.pipe(
          Layer.provide(ServerConfig.layer(config)),
          Layer.provide(Layer.succeed(References.MinimumLogLevel, "Error")),
        ),
      ),
    );
  },
  Effect.provideService(References.LogToStderr, true),
  Effect.mapError((error) => (isReadError(error) ? error : new ReadError({ message: failed }))),
  Effect.tapError((error) => Console.error(error.message)),
);

export const programCommand = Command.make("program").pipe(
  Command.withDescription("List programs left by agents and read their log."),
  Command.withSubcommands([
    Command.make("list", {
      ...common,
      all: Flag.Boolean("all").pipe(
        Flag.withDefault(false),
        Flag.withDescription("Show programs needed by agents."),
      ),
    }).pipe(Command.withHandler((flags) => run(flags))),
    Command.make("log", {
      ...common,
      program: Argument.String("program").pipe(
        Argument.withDescription("pid or pid@startTimeMs"),
        Argument.optional,
      ),
      limit: Flag.Int("limit").pipe(
        Flag.withSchema(PositiveInt.check(Schema.isLessThanOrEqualTo(100))),
        Flag.withDescription("Show 1 to 100 entries, newest first."),
        Flag.withDefault(20),
      ),
      before: Flag.Int("before").pipe(
        Flag.withSchema(NonNegativeInt),
        Flag.withDescription("Show entries older than this sequence number."),
        Flag.optional,
      ),
    }).pipe(Command.withHandler((flags) => run(flags))),
  ]),
);
