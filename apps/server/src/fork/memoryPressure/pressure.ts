const GiB = 1024 ** 3;

export interface MemorySample {
  readonly at: number;
  /** Memory Windows can still promise to programs (RAM plus page file), not free RAM. */
  readonly availableBytes: number;
  readonly limitBytes: number;
}

export type PressureLevel = "ok" | "tight" | "critical";

const TREND_MS = 5_000;
const FORECAST_SECONDS = 15;
const TIGHT_SAMPLES = 3;
const RECOVERY_SAMPLES = 10;

/** What the server and Windows need to keep working; agents may use everything above it. */
const reserveBytes = (limitBytes: number) => Math.min(4 * GiB, Math.max(2 * GiB, limitBytes * 0.1));

/**
 * Turns samples into a level. Critical: the reserve is being used. Tight: at the pace of the
 * last seconds it will be within 15 seconds, for three samples in a row. Leaving either takes
 * ten samples with twice the reserve free, so one episode is not reported as many.
 */
export function makePressureDetector() {
  let samples: Array<MemorySample> = [];
  let level: PressureLevel = "ok";
  let falling = 0;
  let calm = 0;
  return (sample: MemorySample) => {
    samples = [...samples.filter((past) => sample.at - past.at <= TREND_MS), sample];
    const first = samples[0]!;
    const seconds = (sample.at - first.at) / 1000;
    const fallPerSecond =
      seconds <= 0 ? 0 : Math.max(0, (first.availableBytes - sample.availableBytes) / seconds);
    const reserve = reserveBytes(sample.limitBytes);
    const headroom = sample.availableBytes - reserve;
    const willRunOut = headroom < reserve && headroom < fallPerSecond * FORECAST_SECONDS;
    falling = willRunOut ? falling + 1 : 0;
    calm = headroom >= reserve ? calm + 1 : 0;
    if (headroom <= 0) level = "critical";
    else if (level === "ok" && falling >= TIGHT_SAMPLES) level = "tight";
    else if (level !== "ok" && calm >= RECOVERY_SAMPLES) level = "ok";
    return { level, fallPerSecond };
  };
}

export interface AgentJob {
  readonly agent: string;
  readonly threadId: string | undefined;
  readonly rootPid: number;
  readonly pids: ReadonlyArray<number>;
}

export interface ProcessMemory {
  readonly parentPid: number;
  readonly name: string;
  readonly commitBytes: number;
  readonly startedAt: number;
}

export interface AgentCommand {
  readonly agent: string;
  readonly threadId: string | undefined;
  readonly pid: number;
  readonly startedAt: number;
  readonly commitBytes: number;
  readonly processes: number;
  /** Program names only: command lines can carry secrets. */
  readonly names: ReadonlyArray<string>;
}

// The agent itself, its launcher shims and its MCP servers all start within this time.
const AGENT_STARTUP_MS = 10_000;
const HEAVY_SHARE = 0.03;

/** Groups what an agent started after its own startup into commands, each with its children. */
export function agentCommands(
  job: AgentJob,
  processes: ReadonlyMap<number, ProcessMemory>,
): ReadonlyArray<AgentCommand> {
  const live = job.pids.flatMap((pid) => {
    const process = processes.get(pid);
    return process === undefined ? [] : [{ pid, ...process }];
  });
  if (live.length === 0) return [];
  const agentStart =
    processes.get(job.rootPid)?.startedAt ?? Math.min(...live.map((process) => process.startedAt));
  const later = new Map(
    live
      .filter((process) => process.startedAt - agentStart > AGENT_STARTUP_MS)
      .map((process) => [process.pid, process]),
  );
  const topOf = (pid: number) => {
    let top = later.get(pid)!;
    for (;;) {
      const parent = later.get(top.parentPid);
      // Windows reuses pids, so a parent that is not older than its child is another process.
      if (parent === undefined || parent.startedAt >= top.startedAt) return top;
      top = parent;
    }
  };
  const commands = new Map<number, AgentCommand>();
  for (const process of later.values()) {
    const top = topOf(process.pid);
    const command = commands.get(top.pid);
    commands.set(top.pid, {
      agent: job.agent,
      threadId: job.threadId,
      pid: top.pid,
      startedAt: top.startedAt,
      commitBytes: (command?.commitBytes ?? 0) + process.commitBytes,
      processes: (command?.processes ?? 0) + 1,
      names: [...new Set([top.name, ...(command?.names ?? []), process.name])],
    });
  }
  return [...commands.values()];
}

/** The newest heavy command, so the oldest one always gets to finish. */
export function commandToStop(
  commands: ReadonlyArray<AgentCommand>,
  limitBytes: number,
): AgentCommand | undefined {
  return commands
    .filter((command) => command.commitBytes >= limitBytes * HEAVY_SHARE)
    .toSorted((a, b) => b.startedAt - a.startedAt)[0];
}
