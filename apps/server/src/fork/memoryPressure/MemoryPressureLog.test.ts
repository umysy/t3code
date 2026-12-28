import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import * as MemoryPressureLog from "./MemoryPressureLog.ts";
import { WindowsMemory } from "./windowsMemory.ts";

const GiB = 1024 ** 3;

it.effect("records a shortage, its end and the ten-minute peak without stopping anything", () => {
  const reading = { availableBytes: 20 * GiB, limitBytes: 35 * GiB };
  const program = Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const scope = yield* AgentScope;
    const sample = yield* MemoryPressureLog.makeSampler.pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(AgentScope, {
        ...scope,
        windowsJobs: () => [
          {
            agent: "codex",
            threadId: undefined,
            rootPid: 20,
            unit: "unreadable",
            sessionId: null,
            shared: true,
            roots: [20],
            shells: Effect.succeed(null),
            pids: null,
          },
          {
            agent: "claude",
            threadId: "thread",
            rootPid: 10,
            unit: "test",
            sessionId: null,
            shared: false,
            roots: [10],
            shells: Effect.succeed(null),
            pids: [10, 11],
          },
        ],
      }),
      Effect.provideService(WindowsMemory, {
        system: () => reading,
        process: () => ({ commitBytes: 2 * GiB, startedAt: 0 }),
      }),
    );
    const run = Effect.fnUntraced(function* (seconds: number) {
      for (let second = 0; second < seconds; second += 1) {
        yield* sample!();
        yield* TestClock.adjust("1 second");
      }
    });
    yield* run(5);
    reading.availableBytes = 2 * GiB;
    yield* run(5);
    reading.availableBytes = 20 * GiB;
    yield* run(600);

    const text = yield* fs.readFileString(path.join(stateDir, "fork", "memory-pressure.ndjson"));
    const records = text
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(records).toMatchObject([
      { type: "pressure", level: "critical", availableMb: 2048, agentsMb: 4096 },
      { type: "recovered", lowestMb: 2048 },
      { type: "summary", lowestAvailableMb: 2048, peakAgentsMb: 4096, peakAgentProcesses: 2 },
    ]);
  });
  return program.pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-memory-pressure-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  );
});
