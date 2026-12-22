import {
  PrimaryConnectionTarget,
  type EnvironmentConnectionPhase,
} from "@t3tools/client-runtime/connection";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentShellState } from "@t3tools/client-runtime/state/shell";
import { resolveThreadListRowStatus } from "@t3tools/client-runtime/state/thread-status";
import { createEnvironmentThreadShellAtoms } from "@t3tools/client-runtime/state/threads";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { resolveThreadLastVisitedAt } from "../components/Sidebar.logic";
import { createSidebarSummaryAtom } from "./SidebarSummary.logic";

const laptop = EnvironmentId.make("laptop");
const server = EnvironmentId.make("server");
const at = DateTime.makeUnsafe("2026-12-22T00:00:00.000Z");
const codex = ProviderInstanceId.make("codex");

function thread(
  id: string,
  status: OrchestrationV2ThreadShell["status"],
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  const threadId = ThreadId.make(id);
  const runId = status === "idle" ? null : RunId.make(`${id}-run`);
  return {
    id: threadId,
    projectId: ProjectId.make("project"),
    title: id,
    providerInstanceId: codex,
    modelSelection: { instanceId: codex, model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: runId,
    activeRunId: status === "running" ? runId : null,
    status,
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: at,
    updatedAt: at,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

const snapshotOf = (
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
): OrchestrationV2ShellSnapshot => ({
  schemaVersion: 1,
  snapshotSequence: 0,
  projects: [],
  threads: [...threads],
  archivedThreads: [],
});

/** The client's own thread derivation over settable environment state. */
function setup(environmentIds: ReadonlyArray<EnvironmentId> = [laptop, server]) {
  const registry = AtomRegistry.make();
  const catalogOf = (ids: ReadonlyArray<EnvironmentId>, isReady = true) => ({
    isReady,
    entries: new Map(
      ids.map((environmentId) => [
        environmentId,
        {
          target: new PrimaryConnectionTarget({
            environmentId,
            label: environmentId,
            httpBaseUrl: "https://example.test",
            wsBaseUrl: "wss://example.test",
          }),
          profile: Option.none(),
          enabled: true,
        },
      ]),
    ),
  });
  const catalogValueAtom = Atom.make(catalogOf(environmentIds));
  const phaseAtom = Atom.family((_id: EnvironmentId) =>
    Atom.make<EnvironmentConnectionPhase>("connected"),
  );
  const shellAtom = Atom.family((_id: EnvironmentId) =>
    Atom.make<{
      readonly status: EnvironmentShellState["status"];
      readonly snapshot: OrchestrationV2ShellSnapshot | null;
    }>({ status: "live", snapshot: snapshotOf([]) }),
  );
  // Stands for the one server subscription each environment has.
  const opened: Array<EnvironmentId> = [];
  const shellStreamAtom = Atom.family((id: EnvironmentId) =>
    Atom.make((get) => {
      opened.push(id);
      return get(shellAtom(id));
    }),
  );
  const threadShells = createEnvironmentThreadShellAtoms({
    catalogValueAtom,
    connectionPhaseAtom: phaseAtom,
    snapshotAtom: Atom.family((id: EnvironmentId) =>
      Atom.make((get) => get(shellStreamAtom(id)).snapshot),
    ),
    shellStateAtom: Atom.family((id: EnvironmentId) =>
      Atom.make((get) => ({ status: get(shellStreamAtom(id)).status, removedAt: new Map() })),
    ),
    threadFamilyAtom: () => Atom.make(AsyncResult.initial()),
    hiddenThreadTagsAtom: () => Atom.make(null),
    threadGroupsEnabledAtom: () => Atom.make(true),
  });
  const localVisitsAtom = Atom.make<Readonly<Record<string, string>>>({});
  const summaryAtom = createSidebarSummaryAtom({
    catalogReadyAtom: Atom.make((get) => get(catalogValueAtom).isReady),
    environmentsAtom: Atom.make((get) =>
      [...get(catalogValueAtom).entries.keys()].map((environmentId) => ({
        environmentId,
        environmentLabel: environmentId,
        isEnabled: true,
        connectionState: get(phaseAtom(environmentId)),
      })),
    ),
    shellStatusAtom: Atom.family((id: EnvironmentId) =>
      Atom.make((get) => get(shellStreamAtom(id)).status),
    ),
    threadsAtom: threadShells.quietThreadShellsAtom,
    delegatedUnderParentAtom: threadShells.delegatedUnderParentAtom,
    localVisitsAtom,
  });
  // What the sidebar's own thread list keeps mounted.
  registry.mount(threadShells.quietThreadShellsAtom);
  const openedBySidebar = [...opened];
  registry.mount(summaryAtom);
  return {
    openedBySidebar,
    openedWithSummary: [...opened],
    read: () => registry.get(summaryAtom),
    visitHere: (id: EnvironmentId, threadId: string, visitedAt: string) =>
      registry.set(localVisitsAtom, {
        [scopedThreadKey(scopeThreadRef(id, ThreadId.make(threadId)))]: visitedAt,
      }),
    /** What the rows of T3's sidebar show for the same threads. */
    rows: () =>
      registry.get(threadShells.quietThreadShellsAtom).map((shell) =>
        resolveThreadListRowStatus({
          ...shell,
          lastVisitedAt: resolveThreadLastVisitedAt(
            shell.lastVisitedAt,
            registry.get(localVisitsAtom)[
              scopedThreadKey(scopeThreadRef(shell.environmentId, shell.id))
            ],
          ),
        }),
      ),
    list: (ids: ReadonlyArray<EnvironmentId>, isReady = true) =>
      registry.set(catalogValueAtom, catalogOf(ids, isReady)),
    live: (id: EnvironmentId, ...threads: ReadonlyArray<OrchestrationV2ThreadShell>) => {
      registry.set(phaseAtom(id), "connected");
      registry.set(shellAtom(id), { status: "live", snapshot: snapshotOf(threads) });
    },
    /** A lost connection keeps the last rows as a cache. */
    lose: (id: EnvironmentId, phase: EnvironmentConnectionPhase) => {
      registry.set(phaseAtom(id), phase);
      const { snapshot } = registry.get(shellAtom(id));
      registry.set(shellAtom(id), { status: snapshot === null ? "empty" : "cached", snapshot });
    },
  };
}

const question = {
  pendingRuntimeRequest: { id: "request", kind: "user_input", createdAt: at },
} as unknown as Partial<OrchestrationV2ThreadShell>;

describe("DevDesk sidebar summary", () => {
  it("counts running, failed and undecided threads over every live environment", () => {
    const { read, live } = setup();
    live(laptop, thread("a", "running"), thread("b", "failed"), thread("c", "completed"));
    live(server, thread("d", "running"), thread("e", "running", question));
    expect(read()).toMatchObject({
      status: "ready",
      counts: { running: 2, failed: 1, waiting: 1 },
      covered: 2,
      total: 2,
    });
    // The agent waits on work that only the user can finish, such as a sign-in.
    const signIn = { taskId: "login", kind: "command", awaited: true, needsUserAction: true };
    live(server, thread("d", "running", { pendingBackgroundTasks: [signIn] } as never));
    expect(read().counts).toEqual({ running: 1, failed: 1, waiting: 1 });
  });

  it("counts a thread once when its environment reconnects or continues on another one", () => {
    const { read, live, lose, list } = setup();
    live(laptop, thread("a", "running"));
    live(server, thread("b", "running"));
    lose(laptop, "reconnecting");
    list([server, laptop]);
    live(laptop, thread("a", "running"));
    expect(read().counts.running).toBe(2);

    const departed = {
      handoff: { state: "departed", environmentId: server, threadId: ThreadId.make("moved") },
    } as unknown as Partial<OrchestrationV2ThreadShell>;
    live(laptop, thread("a", "running"), thread("moved-from-here", "failed", departed));
    live(server, thread("b", "running"), thread("moved", "running"));
    expect(read().counts).toEqual({ running: 3, failed: 0, waiting: 0 });
  });

  it("leaves subagents and archived threads to the thread that stands for them", () => {
    const { read, live } = setup([laptop]);
    live(
      laptop,
      thread("parent", "running"),
      thread("child", "failed", {
        lineage: {
          rootThreadId: ThreadId.make("parent"),
          parentThreadId: ThreadId.make("parent"),
          relationshipToParent: "subagent",
        },
      }),
      thread("old", "failed", { archivedAt: at }),
    );
    expect(read().counts).toEqual({ running: 1, failed: 0, waiting: 0 });
  });

  it("counts a failure until its row does not show it any more", () => {
    const { read, live, rows } = setup([laptop]);
    const failed = (overrides: Partial<OrchestrationV2ThreadShell> = {}) =>
      thread("a", "failed", {
        latestRun: { id: RunId.make("a-run"), status: "failed", completedAt: at },
        ...overrides,
      } as never);
    live(laptop, failed());
    expect([rows(), read().counts.failed]).toEqual([["failed"], 1]);
    live(laptop, failed({ settledOverride: "settled", settledAt: at }));
    expect([rows(), read().counts.failed]).toEqual([["failed"], 1]);
    // Opened after it failed.
    live(laptop, failed({ lastVisitedAt: DateTime.add(at, { minutes: 1 }) }));
    expect([rows(), read().counts.failed]).toEqual([["ready"], 0]);
    live(laptop, thread("a", "running"));
    expect([rows(), read().counts]).toEqual([["working"], { running: 1, failed: 0, waiting: 0 }]);
    live(laptop, thread("a", "completed"));
    expect([rows(), read().counts]).toEqual([["ready"], { running: 0, failed: 0, waiting: 0 }]);
  });

  it("knows a visit that only this client remembers", () => {
    const { read, live, rows, visitHere } = setup([laptop]);
    const { lastVisitedAt: _, ...failed } = thread("a", "failed", {
      latestRun: { id: RunId.make("a-run"), status: "failed", completedAt: at },
    } as never);
    live(laptop, failed as OrchestrationV2ThreadShell);
    expect([rows(), read().counts.failed]).toEqual([["failed"], 1]);
    visitHere(laptop, "a", "2026-12-22T00:01:00.000Z");
    expect([rows(), read().counts.failed]).toEqual([["ready"], 0]);
  });

  it("reports a disconnected environment as unknown instead of counting its last rows", () => {
    const { read, live, lose } = setup();
    live(laptop, thread("a", "running"));
    live(server, thread("b", "running"), thread("c", "failed"));
    lose(server, "offline");
    expect(read()).toMatchObject({
      status: "ready",
      counts: { running: 1, failed: 0, waiting: 0 },
      covered: 1,
      total: 2,
      environments: [
        { label: "laptop", state: "live", counts: { running: 1 } },
        { label: "server", state: "offline", counts: null },
      ],
    });
    live(server, thread("b", "completed"), thread("c", "failed"));
    expect(read()).toMatchObject({ counts: { running: 1, failed: 1 }, covered: 2 });
  });

  it("tells empty, idle, checking, unavailable and no environments apart", () => {
    const { read, live, lose, list } = setup([laptop]);
    list([], false);
    expect(read().status).toBe("checking");
    list([]);
    expect(read().status).toBe("no-environments");
    list([laptop]);
    expect(read().status).toBe("empty");
    live(laptop, thread("a", "completed"));
    expect(read()).toMatchObject({ status: "ready", counts: { running: 0 } });
    lose(laptop, "connecting");
    expect(read().status).toBe("checking");
    lose(laptop, "error");
    expect(read()).toMatchObject({ status: "unavailable", covered: 0, total: 1 });
  });

  it("does not report an empty environment as empty while another one is unknown", () => {
    const { read, lose } = setup();
    lose(server, "offline");
    expect(read()).toMatchObject({ status: "ready", covered: 1, total: 2 });
  });

  it("reads the sidebar's environment state without opening another subscription", () => {
    const { openedBySidebar, openedWithSummary } = setup();
    expect(openedBySidebar).toEqual([laptop, server]);
    expect(openedWithSummary).toEqual([laptop, server]);
  });
});
