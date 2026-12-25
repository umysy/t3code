import { describe, expect, it } from "@effect/vitest";

import {
  agentCommands,
  commandToStop,
  makePressureDetector,
  type ProcessMemory,
} from "./pressure.ts";

const GiB = 1024 ** 3;
const LIMIT = 35 * GiB;

/** Feeds one reading a second, in GB, and returns the level after each. */
const levels = (readings: ReadonlyArray<number>) => {
  const detect = makePressureDetector();
  return readings.map(
    (gb, second) =>
      detect({ at: second * 1000, availableBytes: gb * GiB, limitBytes: LIMIT }).level,
  );
};

describe("makePressureDetector", () => {
  it.each([
    {
      name: "stays ok while memory is plentiful, however fast it falls",
      readings: [30, 24, 18, 12],
    },
    { name: "stays ok when low but steady", readings: [5, 5, 5, 5, 5, 5, 5, 5] },
    { name: "ignores a dip shorter than three samples", readings: [6, 5.5, 5, 6, 6.5, 7, 7] },
  ])("$name", ({ readings }) => {
    expect(new Set(levels(readings))).toEqual(new Set(["ok"]));
  });

  it("warns before the reserve is reached and is critical inside it", () => {
    expect(levels([8, 7, 6.5, 6, 5.5, 5, 3])).toEqual([
      "ok",
      "ok",
      "ok",
      "ok",
      "tight",
      "tight",
      "critical",
    ]);
  });

  it("recovers only after ten samples with room to spare", () => {
    const low = Array.from({ length: 20 }, () => 5);
    const free = Array.from({ length: 10 }, () => 20);
    const result = levels([3, ...low, ...free]);
    expect(result.slice(0, -1)).not.toContain("ok");
    expect(result.at(-1)).toBe("ok");
  });
});

const process = (
  parentPid: number,
  startedAt: number,
  commitGb: number,
  name = "node.exe",
): ProcessMemory => ({ parentPid, startedAt, commitBytes: commitGb * GiB, name });

describe("agentCommands", () => {
  const processes = new Map([
    [10, process(1, 0, 0.1, "cmd.exe")],
    [11, process(10, 500, 3, "claude.exe")],
    [12, process(11, 2_000, 2, "mcp.exe")],
    [20, process(11, 60_000, 0.1, "bash.exe")],
    [21, process(20, 60_100, 8)],
    // Its shell exited and Windows gave the shell's pid to a younger process.
    [30, process(40, 90_000, 4, "tsrs.exe")],
    [40, process(11, 95_000, 0.1, "git.exe")],
  ]);
  const commands = agentCommands(
    { agent: "claude", threadId: "thread", rootPid: 10, pids: [...processes.keys(), 99] },
    processes,
  );

  it("groups each command with its children and leaves out the agent and its MCP servers", () => {
    expect(
      commands.map(({ pid, processes: count, commitBytes, names }) => ({
        pid,
        count,
        gb: commitBytes / GiB,
        names,
      })),
    ).toEqual([
      { pid: 20, count: 2, gb: 8.1, names: ["bash.exe", "node.exe"] },
      { pid: 30, count: 1, gb: 4, names: ["tsrs.exe"] },
      { pid: 40, count: 1, gb: 0.1, names: ["git.exe"] },
    ]);
  });

  it("picks the newest heavy command, not the largest or the newest", () => {
    expect(commandToStop(commands, LIMIT)?.pid).toBe(30);
    expect(commandToStop([], LIMIT)).toBeUndefined();
  });
});
