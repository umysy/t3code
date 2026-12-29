import type { EnvironmentThreadShell } from "./models.ts";
import { resolveThreadListRowStatus } from "./threadStatus.ts";
import { scopedThreadKey, scopeThreadRef } from "../environment/index.ts";
import type { EnvironmentId, ProjectId, RunId } from "@t3tools/contracts/baseSchemas";
import type { Program, ProgramSnapshot, ProjectUse } from "@t3tools/contracts/programs";
import type { ProgressSnapshot } from "@t3tools/contracts/factory";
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
export type Group = {
  projectKey: string;
  displayName: string;
  memberProjectRefs: readonly { environmentId: EnvironmentId; projectId: ProjectId }[];
};
export type Office = { key: string; name: string; workers: (Worker & { project: string })[] };
/** What needs the user comes first. */
export const POSES = ["ask", "bad", "work", "done", "sleep"] as const satisfies readonly Pose[];
export function toWorker(
  thread: EnvironmentThreadShell,
  lastVisitedAt: string | undefined,
  midnight: number,
): Worker | null {
  if (thread.archivedAt !== null) return null;
  const { environmentId, id, title, projectId, lineage, delegatedFrom, latestRun } = thread;
  const key = scopedThreadKey(scopeThreadRef(environmentId, id));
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

const byUrgency = (a: Worker, b: Worker) => POSES.indexOf(a.pose) - POSES.indexOf(b.pose);
const urgentFirst = (rooms: Office[]) => {
  const priority = (room: Office) => Math.min(...room.workers.map((w) => POSES.indexOf(w.pose)));
  return rooms.sort((a, b) => priority(a) - priority(b));
};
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
    room.workers.push({ ...w, project: room.name });
    for (const child of children.get(w.key) ?? []) add(child, room);
  }
  for (const w of [...roots.sort(byUrgency), ...workers]) {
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
  return { active: urgentFirst(active), quiet };
}

/** Puts the workers of project offices into other rooms, such as one for each state or computer. */
export function rearrange(
  projects: readonly Office[],
  roomOf: (worker: Worker) => Pick<Office, "key" | "name">,
) {
  const rooms = new Map<string, Office>();
  for (const w of projects.flatMap((room) => room.workers)) {
    const { key, name } = roomOf(w);
    const room = rooms.get(key) ?? { key, name, workers: [] };
    rooms.set(key, room);
    room.workers.push(w);
  }
  return urgentFirst([...rooms.values()]);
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
    const row = rows.get(id) ?? {
      projectId: id,
      partial: false,
      cpuPercent: null,
      memoryBytes: null,
      disk: null,
    };
    if (row.partial || running.has(id) || (row.memoryBytes ?? 0) > 0 || (row.cpuPercent ?? 0) > 0)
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

export function progressBatches(
  threads: readonly EnvironmentThreadShell[],
  live: ReadonlySet<EnvironmentId>,
) {
  const groups = new Map<EnvironmentId, RunId[]>();
  const current = new Map<string, RunId>();
  for (const t of threads) {
    const id = t.runtime?.activeRunId;
    if (!id || t.archivedAt !== null || !live.has(t.environmentId)) continue;
    const group = groups.get(t.environmentId) ?? [];
    group.push(id);
    groups.set(t.environmentId, group);
    current.set(scopedThreadKey(scopeThreadRef(t.environmentId, t.id)), id);
  }

  const batches = [];
  for (const [environmentId, ids] of groups) {
    ids.sort();
    for (let offset = 0; offset < ids.length; offset += 1000)
      batches.push({ environmentId, input: { runIds: ids.slice(offset, offset + 1000) } });
  }
  return { current, batches };
}
export function progressCounts(
  current: ReadonlyMap<string, RunId>,
  snapshots: readonly { environmentId: EnvironmentId; rows: ProgressSnapshot }[],
) {
  const results = new Map<string, string>();
  for (const { environmentId, rows } of snapshots) {
    for (const row of rows) {
      const key = scopedThreadKey(scopeThreadRef(environmentId, row.threadId));
      if (current.get(key) === row.runId && row.total > 0)
        results.set(key, row.done + "/" + row.total);
    }
  }
  return results;
}
export const quiet = (p: Program) => p.state === "protected" || p.owner.kind !== "command";
export function programGroups(programs: readonly Program[]) {
  const rank = {
    "left-open": 0,
    "closing-soon": 1,
    kept: 2,
    unknown: 3,
    "in-use": 4,
    protected: 5,
  };
  const bySize = (a: Program, b: Program) => (b.memoryBytes ?? -1) - (a.memoryBytes ?? -1);
  const main = programs
    .filter((p) => !quiet(p) && p.state !== "in-use")
    .sort((a, b) => rank[a.state] - rank[b.state]);
  const folded = {
    active: programs.filter((p) => !quiet(p) && p.state === "in-use").sort(bySize),
    protected: programs.filter(quiet).sort(bySize),
  };
  return { main, folded };
}

export function bytes(value: number | null, unknown: string) {
  if (value === null) return unknown;
  if (value === 0) return "0 B";
  const i = Math.min(4, Math.floor(Math.log2(value) / 10));
  return Number((value / 1024 ** i).toFixed(1)) + " " + ["B", "KiB", "MiB", "GiB", "TiB"][i];
}
