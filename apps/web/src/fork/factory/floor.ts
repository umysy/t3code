import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { resolveThreadListRowStatus } from "@t3tools/client-runtime/state/thread-status";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProgramSnapshot, ProjectUse } from "@t3tools/contracts/programs";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { resolveThreadLastVisitedAt } from "../../components/Sidebar.logic";

export type Pose = "work" | "ask" | "bad" | "done" | "sleep";
export type Worker = Pick<
  EnvironmentThreadShell,
  "environmentId" | "id" | "projectId" | "title"
> & {
  key: string;
  parent: string | null;
  pose: Pose;
  progress: string | null;
};
export type Group = Pick<
  SidebarProjectSnapshot,
  "projectKey" | "displayName" | "memberProjectRefs"
>;
export type Office = { key: string; name: string; workers: Worker[] };
export function toWorker(
  thread: EnvironmentThreadShell,
  visits: Readonly<Record<string, string>>,
  midnight: number,
): Worker | null {
  if (thread.archivedAt !== null) return null;
  const { environmentId, id, title, projectId, lineage, delegatedFrom, latestRun } = thread;
  const key = scopedThreadKey(scopeThreadRef(environmentId, id));
  const lastVisitedAt = resolveThreadLastVisitedAt(thread.lastVisitedAt, visits[key]);
  const status = resolveThreadListRowStatus({ ...thread, lastVisitedAt });
  let pose: Pose;
  switch (status) {
    case "approval":
    case "input":
    case "request":
    case "action":
      pose = "ask";
      break;
    case "limited":
    case "failed":
      pose = "bad";
      break;
    case "preparing":
    case "working":
    case "waiting":
      pose = "work";
      break;
    case "ready":
      if (
        ![
          latestRun?.completedAt,
          latestRun?.startedAt,
          thread.latestUserMessageAt,
          thread.createdAt,
        ].some((at) => at && Date.parse(at) >= midnight)
      )
        return null;
      pose =
        latestRun?.status === "completed"
          ? "done"
          : latestRun?.status === "failed"
            ? "bad"
            : "sleep";
      break;
    default:
      return null;
  }
  const parent =
    delegatedFrom ??
    (lineage.relationshipToParent === "subagent" && lineage.parentThreadId
      ? scopeThreadRef(environmentId, lineage.parentThreadId)
      : null);
  return {
    environmentId,
    id,
    title,
    projectId,
    key,
    parent: parent ? scopedThreadKey(parent) : null,
    pose,
    progress: null,
  };
}

const projectKey = (env: EnvironmentId, id: ProjectId) => JSON.stringify([env, id]);
export function offices(groups: readonly Group[], workers: readonly Worker[]) {
  const rooms = new Map<string, Office>();
  const byProject = new Map<string, Office>();
  for (const group of groups) {
    const room: Office = { key: group.projectKey, name: group.displayName, workers: [] };
    rooms.set(room.key, room);
    for (const ref of group.memberProjectRefs)
      byProject.set(projectKey(ref.environmentId, ref.projectId), room);
  }
  const children = new Map<string, Worker[]>(),
    keys = new Set(workers.map((w) => w.key));
  const roots: Worker[] = [];
  for (const w of workers) {
    if (w.parent && keys.has(w.parent)) {
      const siblings = children.get(w.parent) ?? [];
      siblings.push(w);
      children.set(w.parent, siblings);
    } else roots.push(w);
  }
  const seen = new Set<string>();
  function add(w: Worker, room: Office) {
    if (seen.has(w.key)) return;
    seen.add(w.key);
    room.workers.push(w);
    for (const child of children.get(w.key) ?? []) add(child, room);
  }
  const rank = { ask: 0, bad: 1, work: 2, done: 3, sleep: 4 };
  for (const w of [...roots.sort((a, b) => rank[a.pose] - rank[b.pose]), ...workers]) {
    if (seen.has(w.key)) continue;
    const key = projectKey(w.environmentId, w.projectId);
    const room = byProject.get(key) ?? { key, name: w.projectId, workers: [] };
    rooms.set(room.key, room);
    byProject.set(key, room);
    add(w, room);
  }
  const active: Office[] = [],
    quiet: string[] = [];
  for (const room of rooms.values()) {
    if (room.workers.length) active.push(room);
    else quiet.push(room.name);
  }
  const priority = (room: Office) => Math.min(...room.workers.map((w) => rank[w.pose]));
  active.sort((a, b) => priority(a) - priority(b));
  return { active, quiet };
}

export function usageRows(snapshot: ProgramSnapshot, projects: ReadonlyMap<ProjectId, string>) {
  const rows = new Map(snapshot.projects.map((row) => [row.projectId, row]));
  const running = new Set(
    snapshot.programs.flatMap((p) =>
      p.owner.kind !== "unresolved" && p.owner.projectId ? [p.owner.projectId] : [],
    ),
  );
  const active: ProjectUse[] = [],
    quiet: ProjectUse[] = [];
  for (const id of new Set([...projects.keys(), ...rows.keys(), ...running])) {
    const row = rows.get(id) ?? { projectId: id, cpuPercent: null, memoryBytes: null, disk: null };
    if (snapshot.unreadSessions > 0) active.push({ ...row, cpuPercent: null, memoryBytes: null });
    else if (running.has(id) || (row.memoryBytes ?? 0) > 0 || (row.cpuPercent ?? 0) > 0)
      active.push(row);
    else quiet.push(row);
  }
  return { active, quiet };
}

export function orderRows(
  rows: readonly ProjectUse[],
  previous: readonly ProjectId[],
  locked: boolean,
) {
  const remaining = new Map(rows.map((row) => [row.projectId, row]));
  const held: ProjectUse[] = [];
  for (const id of previous) {
    const row = remaining.get(id);
    if (row) {
      held.push(row);
      remaining.delete(id);
    }
  }
  const memory = (row: ProjectUse) => row.memoryBytes ?? -1;
  const sorted = [...remaining.values()].sort((a, b) => memory(b) - memory(a));
  if (locked) return [...held, ...sorted];
  // Move a row up only when it clearly outweighs its neighbour. New rows enter at full precision.
  for (const row of [...held, ...sorted]) {
    const index = held.indexOf(row);
    if (index < 0) held.push(row);
    let i = index < 0 ? held.length - 1 : index;
    while (i > 0) {
      const above = held[i - 1]!;
      if (row.memoryBytes === null || memory(row) <= memory(above) * (index < 0 ? 1 : 1.1)) break;
      held[i] = above;
      held[--i] = row;
    }
  }
  return held;
}
