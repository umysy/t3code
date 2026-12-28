import { expect, it } from "vite-plus/test";
import { EnvironmentId, ProjectId, ThreadId, RunId } from "@t3tools/contracts/baseSchemas";
import { snapshotFixture } from "@t3tools/contracts/fork/programFixtures";
import { scopedThreadKey, scopeThreadRef } from "../environment/index.ts";
import { bytes, progressCounts, offices, orderRows, usageRows, type Worker } from "./factory.ts";

const a = EnvironmentId.make("a"),
  b = EnvironmentId.make("b");
const projectId = ProjectId.make("repo"),
  other = ProjectId.make("other");
const worker = (key: string, environmentId: EnvironmentId, parent: string | null): Worker => ({
  id: ThreadId.make(key),
  key,
  environmentId,
  parent,
  projectId,
  title: key,
  pose: "work",
  progress: null,
});
it("honours sidebar membership across machines, groups children and folds empty rooms", () => {
  const rooms = offices(
    [
      {
        projectKey: "same",
        displayName: "Repo",
        memberProjectRefs: [
          { environmentId: a, projectId },
          { environmentId: b, projectId },
        ],
      },
      { projectKey: "empty", displayName: "Quiet", memberProjectRefs: [] },
    ],
    [worker("child", b, "main"), worker("main", a, null), worker("peer", b, null)],
  );
  expect(rooms.active.map((room) => room.workers.map((w) => w.key))).toEqual([
    ["main", "child", "peer"],
  ]);
  expect(rooms.quiet).toEqual(["Quiet"]);
});
it("holds small variations and all pointer-time changes, then promotes clear leads", () => {
  const rows = (memoryBytes: number) => [
    { projectId, memoryBytes: 100, partial: false, cpuPercent: null, disk: null },
    { projectId: other, memoryBytes, partial: false, cpuPercent: null, disk: null },
  ];
  const before = [projectId, other];
  expect(orderRows(rows(101), before, false)[0]?.projectId).toBe(projectId);
  expect(orderRows(rows(300), before, true)[0]?.projectId).toBe(projectId);
  expect(orderRows(rows(300), before, false)[0]?.projectId).toBe(other);
  expect(orderRows(rows(101), [], false)[0]?.projectId).toBe(other);
  const unknown = rows(0).map((row) => ({ ...row, memoryBytes: null }));
  expect(orderRows(unknown, before, false).map((r) => r.projectId)).toEqual(before);
  expect(orderRows([unknown[0]!, rows(0)[1]!], before, false)[0]?.projectId).toBe(other);
});
it("keeps a known command visible with no measurement and folds a project without programs", () => {
  const rows = usageRows({ ...snapshotFixture, projects: [] }, new Map([[other, "Other"]]));
  expect(rows.active[0]?.memoryBytes).toBeNull();
  expect(rows.quiet.map((r) => r.projectId)).toEqual([other]);
  expect(bytes(null, "?")).toBe("?");
  expect(bytes(0, "?")).toBe("0 B");
});

it("ignores counts from an earlier run and from a different machine with the same thread id", () => {
  const threadId = ThreadId.make("builder"),
    runId = RunId.make("current");
  const key = scopedThreadKey(scopeThreadRef(a, threadId));
  const row = { threadId, runId, total: 4, done: 1 };
  expect([
    ...progressCounts(new Map([[key, runId]]), [
      { environmentId: a, rows: [row, { ...row, done: 2, runId: RunId.make("old") }] },
      { environmentId: b, rows: [{ ...row, done: 3 }] },
    ]),
  ]).toEqual([[key, "1/4"]]);
});
