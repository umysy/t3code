import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import { ServerConfig } from "../../config.ts";
import { readWindowsProcessTableNative } from "../../process/windowsProcessTable.ts";
import {
  agentCommands,
  commandToStop,
  makePressureDetector,
  type AgentCommand,
  type AgentJob,
  type PressureLevel,
  type ProcessMemory,
} from "./pressure.ts";
import { WindowsMemory } from "./windowsMemory.ts";

const SAMPLE_INTERVAL = "1 second";
const USAGE_SAMPLES = 10;
const SUMMARY_MS = 10 * 60_000;
/** About two months of summaries. The file before this one is kept too. */
const MAX_LOG_BYTES = 2 * 1024 * 1024;
const LISTED_COMMANDS = 5;

const encodeRecord = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const mb = (bytes: number) => Math.round(bytes / 1024 ** 2);
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const describeCommand = (command: AgentCommand) => ({
  agent: command.agent,
  threadId: command.threadId,
  pid: command.pid,
  names: command.names,
  processes: command.processes,
  commitMb: mb(command.commitBytes),
  startedAt: iso(command.startedAt),
});

/**
 * Records when Windows runs short of memory and which command stopping would have relieved it.
 * It never stops anything: the log decides whether the choice is good enough to act on.
 */
export const makeSampler = Effect.gen(function* () {
  if ((yield* HostProcess.Platform) !== "win32") return;
  const memory = yield* WindowsMemory;
  const { windowsJobs } = yield* AgentScope;
  if (memory === null || windowsJobs === undefined) {
    yield* Effect.logWarning("Memory pressure log is off: Windows memory cannot be read");
    return;
  }
  const { stateDir } = yield* ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(stateDir, "fork");
  const logPath = path.join(directory, "memory-pressure.ndjson");
  yield* fs.makeDirectory(directory, { recursive: true });

  const append = Effect.fn("MemoryPressureLog.append")(function* (record: object) {
    const size = yield* fs.stat(logPath).pipe(
      Effect.map((info) => Number(info.size)),
      Effect.orElseSucceed(() => 0),
    );
    if (size > MAX_LOG_BYTES) yield* fs.rename(logPath, `${logPath}.1`);
    yield* fs.writeFileString(logPath, `${yield* encodeRecord(record)}\n`, { flag: "a" });
  });

  const readUsage = (jobs: ReadonlyArray<AgentJob>) => {
    let bytes = 0;
    let processes = 0;
    for (const pid of jobs.flatMap((job) => job.pids)) {
      const process = memory.process(pid);
      if (process === null) continue;
      bytes += process.commitBytes;
      processes += 1;
    }
    return { bytes, processes };
  };

  const readCommands = Effect.fn("MemoryPressureLog.readCommands")(function* (
    jobs: ReadonlyArray<AgentJob>,
  ) {
    const table = new Map(
      ((yield* readWindowsProcessTableNative()) ?? []).map((entry) => [entry.pid, entry]),
    );
    const processes = new Map<number, ProcessMemory>();
    for (const pid of jobs.flatMap((job) => job.pids)) {
      const usage = memory.process(pid);
      const entry = table.get(pid);
      if (usage === null || entry === undefined) continue;
      processes.set(pid, { ...usage, parentPid: entry.ppid, name: entry.name });
    }
    return jobs.flatMap((job) => agentCommands(job, processes));
  });

  const detect = makePressureDetector();
  let samples = 0;
  let level: PressureLevel = "ok";
  let episode: { at: number; lowest: number; target: AgentCommand | undefined } | undefined;
  let summary:
    | { from: number; lowest: number; bytes: number; processes: number; agents: number }
    | undefined;

  // Runs every second, so a span per sample would drown the trace.
  const sample = Effect.fnUntraced(function* () {
    const sampleJobs = windowsJobs();
    const jobs = sampleJobs.flatMap((job) =>
      job.pids?.length ? [{ ...job, pids: job.pids }] : [],
    );
    if (jobs.length === 0 && episode === undefined) return;
    const system = memory.system();
    if (system === null) return;
    const at = yield* Clock.currentTimeMillis;
    const { availableBytes, limitBytes } = system;
    const previous = level;
    const next = detect({ at, availableBytes, limitBytes });
    level = next.level;

    summary ??= { from: at, lowest: availableBytes, bytes: 0, processes: 0, agents: 0 };
    summary.lowest = Math.min(summary.lowest, availableBytes);
    summary.agents = Math.max(summary.agents, jobs.length);
    if (samples % USAGE_SAMPLES === 0 || level !== "ok") {
      const usage = readUsage(jobs);
      summary.bytes = Math.max(summary.bytes, usage.bytes);
      summary.processes = Math.max(summary.processes, usage.processes);
    }
    samples += 1;

    if (episode !== undefined) episode.lowest = Math.min(episode.lowest, availableBytes);
    if (level !== previous && level !== "ok") {
      const commands = yield* readCommands(jobs);
      const target = commandToStop(commands, limitBytes);
      episode ??= { at, lowest: availableBytes, target };
      episode.target ??= target;
      yield* append({
        type: "pressure",
        at: iso(at),
        level,
        availableMb: mb(availableBytes),
        limitMb: mb(limitBytes),
        fallMbPerSecond: mb(next.fallPerSecond),
        agentsMb: mb(readUsage(jobs).bytes),
        wouldStop: target === undefined ? null : describeCommand(target),
        commands: commands
          .toSorted((a, b) => b.commitBytes - a.commitBytes)
          .slice(0, LISTED_COMMANDS)
          .map(describeCommand),
      });
    } else if (level === "ok" && episode !== undefined) {
      const { at: startedAt, lowest, target } = episode;
      episode = undefined;
      const running = target === undefined ? null : memory.process(target.pid);
      yield* append({
        type: "recovered",
        at: iso(at),
        seconds: Math.round((at - startedAt) / 1000),
        lowestMb: mb(lowest),
        // True: it outlived the shortage, so stopping it was not needed. False: it ended, by
        // finishing or by failing.
        wouldStopStillRunning: running !== null && running.startedAt === target?.startedAt,
      });
    }
    if (at - summary.from >= SUMMARY_MS) {
      const { agents, bytes, from, lowest, processes } = summary;
      summary = undefined;
      yield* append({
        type: "summary",
        from: iso(from),
        to: iso(at),
        limitMb: mb(limitBytes),
        lowestAvailableMb: mb(lowest),
        peakAgentsMb: mb(bytes),
        peakAgentProcesses: processes,
        peakAgents: agents,
      });
    }
  });

  return sample;
});

export const layer = Layer.effectDiscard(
  makeSampler.pipe(
    Effect.flatMap((sample) =>
      sample === undefined
        ? Effect.void
        : sample().pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Memory pressure sample failed", { cause }),
            ),
            Effect.repeat(Schedule.spaced(SAMPLE_INTERVAL)),
            Effect.forkScoped,
          ),
    ),
    Effect.catchCause((cause) => Effect.logWarning("Memory pressure log is off", { cause })),
  ),
);
