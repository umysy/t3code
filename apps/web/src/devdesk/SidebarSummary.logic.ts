import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentConnectionSummary } from "@t3tools/client-runtime/state/presentation";
import type { EnvironmentShellStatus } from "@t3tools/client-runtime/state/shell";
import { filterVisibleThreadListThreads } from "@t3tools/client-runtime/state/thread-list";
import { resolveThreadListRowStatus } from "@t3tools/client-runtime/state/thread-status";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { resolveThreadLastVisitedAt } from "../components/Sidebar.logic";

export interface ThreadCounts {
  readonly running: number;
  readonly failed: number;
  /** Threads that cannot go on until the user answers or approves. */
  readonly waiting: number;
}

export interface EnvironmentSummary {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  /** Only a live environment's threads are current; every other state is an unknown. */
  readonly state: "live" | "checking" | "reconnecting" | "offline" | "unavailable";
  readonly empty: boolean;
  readonly counts: ThreadCounts | null;
}

export interface SidebarSummary {
  readonly status: "checking" | "no-environments" | "unavailable" | "empty" | "ready";
  readonly counts: ThreadCounts;
  /** Environments whose threads are current, out of `total` enabled ones. */
  readonly covered: number;
  readonly total: number;
  readonly environments: ReadonlyArray<EnvironmentSummary>;
}

type SummaryEnvironment = Pick<
  EnvironmentConnectionSummary,
  "environmentId" | "environmentLabel" | "isEnabled" | "connectionState"
>;

type LocalVisits = Readonly<Record<string, string>>;

/** By the status that the thread's own row shows, so that the two never disagree. */
function threadCategory(
  thread: EnvironmentThreadShell,
  localVisits: LocalVisits,
): keyof ThreadCounts | null {
  const lastVisitedAt = resolveThreadLastVisitedAt(
    thread.lastVisitedAt,
    localVisits[scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))],
  );
  switch (resolveThreadListRowStatus({ ...thread, lastVisitedAt })) {
    case "approval":
    case "input":
    case "action":
    case "request":
      return "waiting";
    case "failed":
    case "limited":
      return "failed";
    case "ready":
    // The row shows the lost connection and not what the thread did before.
    case "connecting":
    case "reconnecting":
    case "offline":
      return null;
    case "preparing":
    case "working":
    case "waiting":
      return "running";
  }
}

function environmentState(
  phase: SummaryEnvironment["connectionState"],
  shellStatus: EnvironmentShellStatus,
): EnvironmentSummary["state"] {
  if (shellStatus === "live") return "live";
  switch (phase) {
    case "connected":
    case "connecting":
      return "checking";
    case "reconnecting":
      return "reconnecting";
    case "available":
    case "offline":
      return "offline";
    case "error":
    case "unsupported":
      return "unavailable";
  }
}

function summaryStatus(
  catalogReady: boolean,
  environments: ReadonlyArray<EnvironmentSummary>,
): SidebarSummary["status"] {
  if (!catalogReady) return "checking";
  if (environments.length === 0) return "no-environments";
  if (environments.some((environment) => environment.state === "live")) {
    return environments.every((environment) => environment.empty) ? "empty" : "ready";
  }
  return environments.some((environment) => environment.state === "checking")
    ? "checking"
    : "unavailable";
}

/** Reads only state the sidebar already keeps mounted, so it opens no subscription of its own. */
export function createSidebarSummaryAtom(input: {
  readonly catalogReadyAtom: Atom.Atom<boolean>;
  readonly environmentsAtom: Atom.Atom<ReadonlyArray<SummaryEnvironment>>;
  readonly shellStatusAtom: (environmentId: EnvironmentId) => Atom.Atom<EnvironmentShellStatus>;
  readonly threadsAtom: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  readonly delegatedUnderParentAtom: Atom.Atom<ReadonlySet<string>>;
  /** Visits this client remembers, for servers that do not. */
  readonly localVisitsAtom: Atom.Atom<LocalVisits>;
}) {
  return Atom.make((get): SidebarSummary => {
    const threads = new Map<EnvironmentId, Array<EnvironmentThreadShell>>();
    for (const thread of filterVisibleThreadListThreads(get(input.threadsAtom), {
      delegatedUnderParent: get(input.delegatedUnderParentAtom),
    })) {
      const listed = threads.get(thread.environmentId);
      if (listed === undefined) threads.set(thread.environmentId, [thread]);
      else listed.push(thread);
    }
    const localVisits = get(input.localVisitsAtom);
    const totals = { running: 0, failed: 0, waiting: 0 };
    const environments = get(input.environmentsAtom)
      .filter((environment) => environment.isEnabled)
      .map(({ environmentId, environmentLabel, connectionState }): EnvironmentSummary => {
        const state = environmentState(connectionState, get(input.shellStatusAtom(environmentId)));
        const base = { environmentId, label: environmentLabel, state };
        if (state !== "live") return { ...base, empty: false, counts: null };
        const listed = threads.get(environmentId) ?? [];
        const counts = { running: 0, failed: 0, waiting: 0 };
        for (const thread of listed) {
          const category = threadCategory(thread, localVisits);
          if (category === null) continue;
          counts[category] += 1;
          totals[category] += 1;
        }
        return { ...base, empty: listed.length === 0, counts };
      });
    const next: SidebarSummary = {
      status: summaryStatus(get(input.catalogReadyAtom), environments),
      counts: totals,
      covered: environments.filter((environment) => environment.state === "live").length,
      total: environments.length,
      environments,
    };
    // Most thread updates change no count, and an unchanged value renders nothing.
    const previous = Option.getOrNull(get.self<SidebarSummary>());
    return previous !== null && JSON.stringify(previous) === JSON.stringify(next) ? previous : next;
  }).pipe(Atom.withLabel("devdesk-sidebar-summary"));
}
