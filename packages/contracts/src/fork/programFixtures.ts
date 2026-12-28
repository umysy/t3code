import { ProjectId, ThreadId } from "../baseSchemas.ts";
import type { ProgramSnapshot, ProgramLogResult, Program } from "../programs.ts";

const sampledAt = "2026-12-28T12:00:00.000Z";
const projectId = ProjectId.make("factory-project");
export const commandFixture: Program = {
  id: { pid: 4201, startTimeMs: Date.parse(sampledAt) - 3600000 },
  owner: { kind: "command", threadId: ThreadId.make("builder"), projectId, agent: "codex" },
  names: ["node.exe"],
  processes: 2,
  state: "left-open",
  since: sampledAt,
  keep: null,
  cpuPercent: null,
  memoryBytes: 134217728,
  startedAt: "2026-12-28T11:00:00.000Z",
  listening: true,
};
export const snapshotFixture: ProgramSnapshot = {
  coverage: "ready",
  unreadSessions: 0,
  sampledAt,
  programs: [
    commandFixture,
    {
      ...commandFixture,
      id: { ...commandFixture.id, pid: 4202 },
      owner: { kind: "agent", agent: "codex", projectId: null, threadId: null },
      names: ["codex.exe"],
      state: "protected",
      since: null,
      memoryBytes: null,
      listening: null,
    },
  ],
  projects: [{ projectId, partial: false, cpuPercent: null, memoryBytes: 134217728, disk: null }],
  requests: [
    {
      id: "request",
      program: commandFixture.id,
      requestedBy: ThreadId.make("reviewer"),
      names: commandFixture.names,
      reason: "Finished testing",
      at: sampledAt,
      expiresAt: "2026-12-28T13:00:00.000Z",
    },
  ],
};
export const logFixture: ProgramLogResult = {
  entries: [
    {
      seq: 1,
      at: sampledAt,
      program: commandFixture.id,
      actor: { kind: "t3" },
      owner: commandFixture.owner,
      names: commandFixture.names,
      memoryBytes: commandFixture.memoryBytes,
      action: { kind: "observed" },
    },
  ],
};
