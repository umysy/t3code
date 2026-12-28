import * as HostProcess from "@t3tools/shared/HostProcess";
import { factoryState } from "../fork/programs/factoryState.ts";
import { outsideWindowsJob } from "../process/windowsJob.ts";
import * as NodeReadlinePromises from "node:readline/promises";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { NonNegativeInt, PositiveInt } from "@t3tools/contracts/baseSchemas";
import * as P from "@t3tools/contracts/programs";
import * as Context from "effect/Context";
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
import {
  nonAgentName,
  advice,
  quote,
  closeText,
  actionText,
  size,
  time,
} from "../fork/programs/wording.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { baseDirFlag, resolveCliAuthConfig } from "./config.ts";
import type { ServerClient } from "./runningServer.ts";
import { jsonFlag, printJson } from "./thread.ts";

type Server = ServerClient["programs"];
type Client = {
  computer?: P.ProgramComputer;
  log: (
    input: typeof P.ProgramCliLog.Type,
  ) => Effect.Effect<Extract<P.ProgramDocument, { kind: "log" }>["value"], ReadError>;
  manage: (input: P.ProgramCliInput) => Effect.Effect<P.ProgramCliReply, ReadError>;
};
type Snapshot = P.ProgramSnapshot & {
  projectNames: Readonly<Record<string, string>>;
  threadNames: Readonly<Record<string, string>>;
};
class ReadError extends Schema.TaggedError<ReadError>()("ProgramReadError", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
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
            P.programNames(r.names).join(", ") +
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
          column(P.programNames(p.names).join(", ") || "unknown", nameWidth),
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
  command = "log",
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
        pid,
        ...(before === undefined ? {} : { before }),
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
        "Several programs used this pid. Run t3 program " +
        command +
        " with one of: " +
        [...matches.keys()].join(", "),
    });
  const id = matches.values().next().value;
  if (!id)
    return yield* new ReadError({
      message: "No matching program. Check t3 program list --all or t3 program log.",
    });
  return id;
});

const common = {
  computer: Flag.String("computer").pipe(
    Flag.withDescription("Whole computer name or environment id."),
    Flag.optional,
  ),
  baseDir: baseDirFlag,
  json: jsonFlag,
};
type Flags = { computer: Option.Option<string>; baseDir: Option.Option<string>; json: boolean } & (
  | { kind: "switch"; enabled: boolean }
  | ManageFlags
  | { all: boolean }
  | { program: Option.Option<string>; before: Option.Option<number>; limit: number }
);
const durations = { "30m": 30, "2h": 120, "1d": 1440 };
type ManageFlags = { program: string; json: boolean } & (
  | { kind: "close"; reason: Option.Option<string>; yes: boolean }
  | { kind: "keep"; purpose: string; duration: keyof typeof durations; closeAfter: boolean }
);
const unknownOutcome = "Outcome unknown. Check t3 program list before retrying.";
const question = (p: P.Program, s: Snapshot, computer?: P.ProgramComputer) => {
  const id = p.owner.kind !== "unresolved" && p.owner.threadId;
  const from = id ? " from " + quote(title(s.threadNames, id)) : "";
  const why = p.listening
    ? "is listening on a port"
    : p.state === "in-use"
      ? "is in use"
      : "is kept";
  return clean(
    P.programNames(p.names).join(", ") +
      " (" +
      p.id.pid +
      ")" +
      (computer ? " on " + quote(computer.label) : "") +
      from +
      " " +
      why +
      ". Close it? [y/N] ",
  );
};
const ask = (text: string) =>
  Effect.promise(async (signal) => {
    const terminal = NodeReadlinePromises.createInterface({
      input: process.stdin,
      output: process.stderr,
    });
    const closed = new AbortController();
    terminal.once("close", () => closed.abort());
    try {
      const answer = await terminal.question(text, {
        signal: AbortSignal.any([signal, closed.signal]),
      });
      return /^(y|yes)$/i.test(answer.trim());
    } catch {
      return false;
    } finally {
      terminal.close();
    }
  });
function describeReply({ actor, result }: P.ProgramCliReply, program: P.Program | undefined) {
  switch (result.kind) {
    case "read-only":
      return (
        "Read only. " +
        (actor.kind === "unknown"
          ? {
              client: "Use the local T3 CLI on Windows.",
              sessions: "T3 could not read all agent sessions.",
              process: "T3 could not verify the calling process.",
              thread: "T3 could not identify one thread for this process.",
            }[actor.why]
          : "Caller unknown.")
      );
    case "reason-required":
      return "Agents must give --reason text.";
    case "page-only":
      return "Agree to closing by itself on the Factory page.";
    case "error":
      return advice[result.code].replaceAll("t3_program_", "t3 program ");
    case "confirm":
      return "Confirmation required. Run with --yes to close.";
    case "asked":
      return "Asked the user. Leave it running and wait for their decision.";
    case "closed":
      return (
        "Closed." +
        (program?.memoryBytes != null ? " It used " + size(program.memoryBytes) + "." : "")
      );
    case "kept":
      return (
        "Kept until " +
        new Intl.DateTimeFormat("en-GB", {
          weekday: "short",
          hour: "2-digit",
          minute: "2-digit",
        }).format(Date.parse(result.keep.until)) +
        ". " +
        (result.keep.afterwards === "close"
          ? "Auto-close proposed. Wait for user agreement on the Factory page."
          : "T3 asks you then.")
      );
    default:
      return closeText(result, "t3 program list");
  }
}
export const ProgramPrompt = Context.Reference<typeof ask | null>("t3/cli/ProgramPrompt", {
  defaultValue: () => (process.stdin.isTTY && process.stderr.isTTY ? ask : null),
});
const validInput = Schema.is(P.ProgramCliInput);
const manage = Effect.fn("cli.program.manage")(function* (
  client: Client,
  s: Snapshot,
  flags: ManageFlags,
) {
  const program = yield* resolveProgram(client, s, flags.program, flags.kind);
  const reason = flags.kind === "close" ? Option.getOrUndefined(flags.reason)?.trim() : undefined;
  const payload: P.ProgramCliInput =
    flags.kind === "close"
      ? { kind: "close", program, yes: flags.yes, ...(reason ? { reason } : {}) }
      : {
          kind: "keep",
          program,
          purpose: flags.purpose.trim(),
          minutes: durations[flags.duration],
          afterwards: flags.closeAfter ? "close" : "ask",
        };
  if (!validInput(payload))
    return yield* new ReadError({ message: "Use 1 to 200 characters for purpose or reason." });
  const send = client.manage;
  const prompt = yield* ProgramPrompt;
  let reply = yield* send(payload);
  let target = s.programs.find((p) => key(p.id) === key(program));
  if (
    reply.result.kind === "confirm" &&
    reply.actor.kind === "user" &&
    payload.kind === "close" &&
    !payload.yes &&
    prompt
  ) {
    target = reply.result.program;
    if (!(yield* prompt(question(target, s, client.computer)))) {
      if (flags.json)
        yield* printJson({
          computer: client.computer,
          actor: reply.actor,
          result: { kind: "cancelled" },
        });
      return yield* new ReadError({ message: "Cancelled. Nothing changed." });
    }
    reply = yield* send({ ...payload, yes: true });
  }
  if (flags.json) yield* printJson({ computer: client.computer, ...reply });
  const message = describeReply(reply, target);
  if (!["closed", "already-ended", "asked", "kept"].includes(reply.result.kind))
    return yield* new ReadError({ message });
  if (!flags.json) yield* Console.log(message);
});
const connect = Effect.fn("cli.program.connect")(function* (
  server: Server,
  selector: Option.Option<string>,
): Effect.fn.Return<{ client: Client; s: Snapshot }, ReadError> {
  if (Option.isNone(selector))
    return {
      s: yield* server
        .snapshot({ headers: {} })
        .pipe(Effect.mapError((cause) => new ReadError({ message: failed, cause }))),
      client: {
        log: (payload) =>
          server
            .log({ headers: {}, payload })
            .pipe(Effect.mapError((cause) => new ReadError({ message: failed, cause }))),
        manage: (payload) =>
          server.manage({ headers: {}, payload }).pipe(
            Effect.timeout("30 seconds"),
            Effect.mapError((cause) => new ReadError({ message: unknownOutcome, cause })),
          ),
      },
    };
  const call = Effect.fn("cli.program.computer")(function* (
    command: P.ProgramCommand,
    computer?: P.ProgramComputer,
  ) {
    const reply = yield* server
      .computer({
        headers: {},
        payload: {
          command,
          target: computer ? { id: computer.environmentId } : { nameOrId: selector.value },
        },
      })
      .pipe(
        Effect.timeout("35 seconds"),
        Effect.mapError(
          (cause) =>
            new ReadError({
              message:
                command.kind === "manage"
                  ? unknownOutcome.replace("list", "list --computer " + computer?.environmentId)
                  : failed,
              cause,
            }),
        ),
      );
    if ("error" in reply)
      return yield* new ReadError({
        message: [
          clean(reply.error),
          ...reply.candidates.map((c) => clean(c.label + "  " + c.environmentId)),
        ].join("\n"),
      });
    return reply;
  });
  const { computer, document } = yield* call({ kind: "snapshot" });
  if (document.kind !== "snapshot") return yield* new ReadError({ message: failed });
  return {
    s: document.value,
    client: {
      computer,
      log: (input) =>
        call({ kind: "log", input }, computer).pipe(
          Effect.flatMap(({ document }) =>
            document.kind === "log"
              ? Effect.succeed(document.value)
              : Effect.fail(new ReadError({ message: failed })),
          ),
        ),
      manage: (input) =>
        call({ kind: "manage", input }, computer).pipe(
          Effect.flatMap(({ document }) =>
            document.kind === "manage"
              ? Effect.succeed(document.value)
              : Effect.fail(new ReadError({ message: unknownOutcome })),
          ),
        ),
    },
  };
});
const read = Effect.fn("cli.program.read")(function* (server: Server, flags: Flags) {
  if ("kind" in flags && flags.kind === "switch") {
    const answer = yield* server
      .switchFactory({ headers: {}, payload: { enabled: flags.enabled } })
      .pipe(Effect.mapError((cause) => new ReadError({ message: failed, cause })));
    if (answer !== "ok")
      return yield* new ReadError({
        message:
          answer === "denied"
            ? userOnly
            : "Could not change the factory setting. Check the Factory page.",
      });
    return yield* Console.log(flags.enabled ? "Factory on." : "Factory off.");
  }
  const { s, client } = yield* connect(server, flags.computer);
  if (s.coverage === "off") return yield* new ReadError({ message: P.factoryOffMessage });
  const { computer } = client;
  if (computer && !flags.json)
    yield* Console.log(clean("Computer " + computer.label + "  " + computer.environmentId));
  if (s.coverage === "unsupported")
    return yield* new ReadError({
      message: "This server cannot inspect programs. Use T3 Code on Windows.",
    });
  if ("kind" in flags) return yield* manage(client, s, flags);
  if ("all" in flags) {
    if (s.coverage !== "ready")
      return yield* new ReadError({
        message: s.coverage === "starting" ? "T3 Code is starting. Retry shortly." : failed,
      });
    return yield* flags.json ? printJson({ computer, ...s }) : Console.log(list(s, flags.all));
  }
  const program = Option.isSome(flags.program)
    ? yield* resolveProgram(client, s, flags.program.value)
    : undefined;
  const result = yield* client.log({
    ...(program ? { program } : {}),
    ...(Option.isSome(flags.before) ? { before: flags.before.value } : {}),
  });
  const entries = result.entries.slice(0, flags.limit);
  if (flags.json) return yield* printJson({ computer, ...result, entries });
  const lines = entries.map((e) => {
    const who =
      e.actor.kind === "agent"
        ? "agent " + agent(result.threadNames, e.actor.threadId, e.actor.remote)
        : nonAgentName(e.actor);
    return clean(
      [
        time(e.at),
        key(e.program),
        P.programNames(e.names).join(", "),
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
        (computer ? "--computer " + computer.environmentId + " " : "") +
        (program ? key(program) + " " : "") +
        "--before " +
        last.seq +
        " --limit " +
        flags.limit,
    );
  yield* Console.log(lines.join("\n") || "No matching records.");
});

const userOnly =
  "Only a verified local user can switch the factory. Agents cannot change this setting.";
export const recoveryTerminal = Context.Reference<() => boolean>("t3/cli/RecoveryTerminal", {
  defaultValue: () => () =>
    Boolean(process.stdin.isTTY && process.stderr.isTTY && outsideWindowsJob()),
});
const run = Effect.fn("cli.program.run")(
  function* (flags: Flags) {
    const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel, {
      quietLogs: true,
      prepareDirectories: false,
    });
    const state = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
    if (Option.isNone(state) && "kind" in flags && flags.kind === "switch" && !flags.enabled) {
      const env = yield* HostProcess.Environment;
      const verified = yield* Effect.sync(yield* recoveryTerminal).pipe(
        Effect.catchCause(() => Effect.succeed(false)),
      );
      if (
        (yield* HostProcess.Platform) !== "win32" ||
        !verified ||
        env.T3CODE_THREAD_ID ||
        env.CODEX_THREAD_ID ||
        env.CLAUDECODE
      )
        return yield* new ReadError({ message: userOnly });
      const files = yield* factoryState(config.stateDir);
      yield* files
        .save(yield* files.manual(false))
        .pipe(
          Effect.mapError(
            (cause) => new ReadError({ message: "Could not save the factory setting.", cause }),
          ),
        );
      return yield* Console.log("Factory off.");
    }
    if (Option.isNone(state))
      return yield* new ReadError({
        message: "T3 Code is not running. Start T3 Code, then retry.",
      });
    const RunningServer = yield* Effect.promise(() => import("./runningServer.ts"));
    const EnvironmentAuth = yield* Effect.promise(() => import("../auth/EnvironmentAuth.ts"));
    yield* RunningServer.serverClient(
      state.value.origin,
      "kind" in flags
        ? [AuthOrchestrationReadScope, AuthOrchestrationOperateScope]
        : [AuthOrchestrationReadScope],
    ).pipe(
      Effect.flatMap((client) => read(client.programs, flags)),
      "kind" in flags
        ? Effect.timeoutOrElse({
            duration: "110 seconds",
            orElse: () => Effect.fail(new ReadError({ message: unknownOutcome })),
          })
        : Effect.timeout(Option.isSome(flags.computer) ? "110 seconds" : "30 seconds"),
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
  Effect.catch((error) =>
    Effect.gen(function* () {
      yield* Console.error(error.message);
      // Let Node drain pending HTTP handles on Windows before it exits.
      process.exitCode = 1;
    }),
  ),
);

export const programCommand = Command.make("program").pipe(
  Command.withDescription("List, keep or close programs left by agents and read their log."),
  Command.withSubcommands([
    ...(["on", "off"] as const).map((name) =>
      Command.make(name, { baseDir: baseDirFlag }).pipe(
        Command.withHandler(({ baseDir }) =>
          run({
            baseDir,
            computer: Option.none(),
            json: false,
            kind: "switch",
            enabled: name === "on",
          }),
        ),
      ),
    ),
    Command.make("close", {
      ...common,
      program: Argument.String("program"),
      reason: Flag.String("reason").pipe(Flag.optional),
      yes: Flag.Boolean("yes").pipe(
        Flag.withDefault(false),
        Flag.withDescription("Confirm closing without a prompt."),
      ),
    }).pipe(Command.withHandler((flags) => run({ ...flags, kind: "close" }))),
    Command.make("keep", {
      ...common,
      program: Argument.String("program"),
      purpose: Flag.String("purpose"),
      duration: Flag.Literals("for", ["30m", "2h", "1d"]),
      closeAfter: Flag.Boolean("close-after").pipe(
        Flag.withDefault(false),
        Flag.withDescription("Propose automatic closing to the user."),
      ),
    }).pipe(Command.withHandler((flags) => run({ ...flags, kind: "keep" }))),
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
