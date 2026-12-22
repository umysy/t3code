import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "./atom-registry";
import { pendingThreadCreationOutcomesAtom } from "./pending-thread-creation";
import { threadOutboxManager } from "./thread-outbox";
import type { QueuedThreadMessage } from "./thread-outbox-model";
import {
  catchUpEnvironmentThread,
  startOpeningEnvironmentThread,
  threadDetailRetention,
} from "./threads";
import { createThreadDetailRetentionController } from "./thread-detail-retention";
import type { EnvironmentThreadStatus } from "@t3tools/client-runtime/state/threads";
import { Atom, AtomRegistry } from "effect/reactivity";

const loads = vi.hoisted(() => [] as string[]);

vi.mock("../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("../connection/catalog", () => ({ environmentCatalog: {} }));
vi.mock("./shell", () => ({ environmentShell: {} }));
vi.mock("@t3tools/client-runtime/state/threads", async (importOriginal) => {
  const { Atom } = await import("effect/reactivity");
  const stateAtom = Atom.family((key: string) =>
    Atom.make(() => {
      loads.push(key);
      return null;
    }),
  );
  return {
    ...(await importOriginal<object>()),
    createThreadFamilyAtoms: () => ({}),
    createOlderSettledThreadAtoms: () => ({}),
    createThreadEnvironmentAtoms: () => ({}),
    createEnvironmentThreadDetailAtoms: () => ({}),
    createEnvironmentThreadShellAtoms: () => ({}),
    createEnvironmentThreadStateAtoms: () => ({
      stateAtom: (environmentId: string, threadId: string) =>
        stateAtom(`${environmentId}:${threadId}`),
    }),
  };
});

const environmentId = EnvironmentId.make("environment-1");
const threadId = ThreadId.make("thread-1");
const threadKey = `${environmentId}:${threadId}`;
const creation: QueuedThreadMessage = {
  environmentId,
  threadId,
  messageId: MessageId.make("message-1"),
  commandId: CommandId.make("command-1"),
  text: "Fix the flaky login test",
  attachments: [],
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.6-sol" },
  creation: {
    projectId: ProjectId.make("project-1"),
    workspaceMode: "local",
    branch: "main",
    worktreePath: null,
  },
  createdAt: "2026-08-24T12:00:00.000Z",
};

describe("startOpeningEnvironmentThread", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    threadDetailRetention.disposeAll();
    vi.runAllTimers();
    vi.useRealTimers();
    loads.length = 0;
    appAtomRegistry.set(threadOutboxManager.queuedMessagesByThreadKeyAtom, {});
    appAtomRegistry.set(pendingThreadCreationOutcomesAtom, {});
  });

  it("waits for a queued thread creation to be delivered before loading the thread", () => {
    appAtomRegistry.set(threadOutboxManager.queuedMessagesByThreadKeyAtom, {
      [threadKey]: [creation],
    });
    startOpeningEnvironmentThread(environmentId, threadId);
    expect(loads).toEqual([]);

    appAtomRegistry.set(threadOutboxManager.queuedMessagesByThreadKeyAtom, {});
    appAtomRegistry.set(pendingThreadCreationOutcomesAtom, {
      [threadKey]: { kind: "delivered", message: creation },
    });
    startOpeningEnvironmentThread(environmentId, threadId);
    expect(loads).toEqual([threadKey]);
  });

  it("does not load a thread whose creation failed", () => {
    appAtomRegistry.set(pendingThreadCreationOutcomesAtom, {
      [threadKey]: { kind: "failed", message: creation, reason: "Checkout failed" },
    });
    startOpeningEnvironmentThread(environmentId, threadId);
    expect(loads).toEqual([]);
  });

  it("loads threads without a pending creation", () => {
    const { creation: _creation, ...followUp } = creation;
    const otherThreadId = ThreadId.make("thread-2");
    appAtomRegistry.set(threadOutboxManager.queuedMessagesByThreadKeyAtom, {
      [threadKey]: [followUp],
    });
    startOpeningEnvironmentThread(environmentId, threadId);
    startOpeningEnvironmentThread(environmentId, otherThreadId);
    expect(loads).toEqual([threadKey, `${environmentId}:${otherThreadId}`]);
  });

  it("deduplicates repeated opening holds and one-shot catch-up for the same thread", () => {
    startOpeningEnvironmentThread(environmentId, threadId);
    startOpeningEnvironmentThread(environmentId, threadId);
    catchUpEnvironmentThread(environmentId, threadId);
    expect(loads).toEqual([threadKey]);
    expect(threadDetailRetention.snapshot().openingKeys).toEqual([threadKey]);
  });
});

describe("createThreadDetailRetentionController", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.runAllTimers();
    vi.useRealTimers();
  });

  function makeControllerHarness(overrides?: {
    readonly openingHoldMs?: number;
    readonly catchUpTimeoutMs?: number;
    readonly idleRetentionTtlMs?: number;
    readonly maxRetainedCount?: number;
    readonly maxCatchUpCount?: number;
  }) {
    const registry = AtomRegistry.make({ defaultIdleTTL: 0 });
    const statusAtoms = new Map<string, Atom.Writable<EnvironmentThreadStatus>>();
    const mounts = new Map<string, number>();
    const activeMounts = new Map<string, number>();

    const getStatusAtom = (key: string) => {
      let atom = statusAtoms.get(key);
      if (atom === undefined) {
        atom = Atom.make<EnvironmentThreadStatus>("cached").pipe(Atom.keepAlive);
        statusAtoms.set(key, atom);
      }
      return atom;
    };

    const stateAtom = Atom.family((key: string) => {
      const source = getStatusAtom(key);
      return Atom.make((get) => {
        mounts.set(key, (mounts.get(key) ?? 0) + 1);
        activeMounts.set(key, (activeMounts.get(key) ?? 0) + 1);
        get.addFinalizer(() => {
          activeMounts.set(key, (activeMounts.get(key) ?? 1) - 1);
        });
        return get(source);
      }).pipe(Atom.setIdleTTL(0));
    });

    const controller = createThreadDetailRetentionController<EnvironmentThreadStatus>({
      registry,
      stateAtom: (envId, tid) => stateAtom(`${envId}:${tid}`),
      getStatus: (status) => status,
      openingHoldMs: overrides?.openingHoldMs ?? 3_000,
      catchUpTimeoutMs: overrides?.catchUpTimeoutMs ?? 10_000,
      idleRetentionTtlMs: overrides?.idleRetentionTtlMs ?? 30_000,
      maxRetainedCount: overrides?.maxRetainedCount ?? 2,
      maxCatchUpCount: overrides?.maxCatchUpCount ?? 2,
    });

    return {
      registry,
      controller,
      setStatus: (envId: EnvironmentId, tid: ThreadId, status: EnvironmentThreadStatus) => {
        registry.set(getStatusAtom(`${envId}:${tid}`), status);
      },
      mountCount: (envId: EnvironmentId, tid: ThreadId) => mounts.get(`${envId}:${tid}`) ?? 0,
      activeCount: (envId: EnvironmentId, tid: ThreadId) =>
        activeMounts.get(`${envId}:${tid}`) ?? 0,
      dispose: () => {
        controller.disposeAll();
        registry.dispose();
      },
    };
  }

  it("releases one-shot catch-up resources immediately when the synchronized marker arrives", () => {
    const h = makeControllerHarness();
    const t1 = ThreadId.make("catch-up-1");
    h.setStatus(environmentId, t1, "synchronizing");

    h.controller.catchUpOnce(environmentId, t1);
    h.controller.catchUpOnce(environmentId, t1);
    expect(h.mountCount(environmentId, t1)).toBe(1);
    expect(h.activeCount(environmentId, t1)).toBe(1);
    expect(h.controller.snapshot().catchUpKeys).toEqual([`${environmentId}:${t1}`]);

    // Synchronized marker moves status to live -> one-shot hold releases immediately.
    h.setStatus(environmentId, t1, "live");
    vi.advanceTimersByTime(1);
    expect(h.activeCount(environmentId, t1)).toBe(0);
    expect(h.controller.snapshot().totalHeld).toBe(0);
    h.dispose();
  });

  it("bounds retained detail views by count and TTL and reuses live mounts on quick reopen", () => {
    const h = makeControllerHarness({ maxRetainedCount: 2, idleRetentionTtlMs: 5_000 });
    const t1 = ThreadId.make("retained-1");
    const t2 = ThreadId.make("retained-2");
    const t3 = ThreadId.make("retained-3");

    // Enter t1, then leave: mount stays alive via bounded retention without teardown/remount.
    h.controller.activateScreen(environmentId, t1);
    h.controller.retainOnLeave(environmentId, t1);
    expect(h.mountCount(environmentId, t1)).toBe(1);
    expect(h.activeCount(environmentId, t1)).toBe(1);
    expect(h.controller.snapshot().retainedKeys).toEqual([`${environmentId}:${t1}`]);

    // Quick reopen while retained does not create a duplicate subscription.
    h.controller.startOpening(environmentId, t1);
    expect(h.mountCount(environmentId, t1)).toBe(1);
    expect(h.activeCount(environmentId, t1)).toBe(1);

    // Leave t1, t2, t3 -> maxRetainedCount (2) evicts the oldest (t1).
    h.controller.retainOnLeave(environmentId, t1);
    h.controller.activateScreen(environmentId, t2);
    h.controller.retainOnLeave(environmentId, t2);
    h.controller.activateScreen(environmentId, t3);
    h.controller.retainOnLeave(environmentId, t3);
    vi.advanceTimersByTime(1);

    expect(h.activeCount(environmentId, t1)).toBe(0);
    expect(h.activeCount(environmentId, t2)).toBe(1);
    expect(h.activeCount(environmentId, t3)).toBe(1);
    expect(h.controller.snapshot().retainedKeys).toEqual([
      `${environmentId}:${t2}`,
      `${environmentId}:${t3}`,
    ]);

    // TTL expiry releases all remaining subscriptions and timers.
    vi.advanceTimersByTime(5_000);
    vi.advanceTimersByTime(1);
    expect(h.activeCount(environmentId, t2)).toBe(0);
    expect(h.activeCount(environmentId, t3)).toBe(0);
    expect(h.controller.snapshot().totalHeld).toBe(0);
    h.dispose();
  });
});
