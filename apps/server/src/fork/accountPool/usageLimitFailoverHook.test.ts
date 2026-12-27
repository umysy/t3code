import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { CommandId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { type ServerProvider } from "@t3tools/contracts/server";
import { type UsageLimitSourceSnapshot } from "@t3tools/contracts/providerUsageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  limitRecoveryCommand,
  MAX_OVERDUE_ARM_MS,
} from "../../orchestration-v2/usageLimitRecovery.ts";
import * as ProcessRunner from "../../processRunner.ts";
import { ProviderRegistry } from "../../provider/ProviderRegistry.ts";
import { UsageLimitSources } from "../../usage/UsageLimitSources.ts";
import * as AccountPool from "./AccountPoolService.ts";
import * as Failover from "./usageLimitFailoverHook.ts";

const now = 0;
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const codex = ProviderDriverKind.make("codex");
const claude = ProviderDriverKind.make("claudeAgent");
const antigravity = ProviderDriverKind.make("antigravity");
const primary = ProviderInstanceId.make("primary");
const backup = ProviderInstanceId.make("backup");
const model = "requested-model";
const cmaHome = "/fixture/home/.codex";
const cmaSources = () =>
  [
    {
      id: UsageLimitSourceId.make("cma"),
      kind: "cma",
      label: "CMA",
      checkedAt: iso(now),
      accounts: [
        { id: "1", driver: codex, current: true, usageLimits: usage(100, 30_000) },
        { id: "2", driver: codex, email: "backup@example.com", usageLimits: usage(20, 20_000) },
      ],
    },
  ] satisfies ReadonlyArray<UsageLimitSourceSnapshot>;

const usage = (usedPercent: number, resetMs: number) => ({
  checkedAt: iso(now),
  windows: [
    {
      id: "primary",
      kind: "session" as const,
      label: "5-hour",
      usedPercent,
      resetsAt: iso(resetMs),
    },
  ],
});

const provider = (
  driver: ProviderDriverKind,
  instanceId: ProviderInstanceId,
  usageLimits: ServerProvider["usageLimits"],
  slug = model,
): ServerProvider => ({
  driver,
  instanceId,
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: iso(now),
  models: [{ slug, name: slug, isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
  ...(usageLimits === undefined ? {} : { usageLimits }),
  ...(driver === codex ? { runtimePaths: { homePath: cmaHome, shadowHomePath: null } } : {}),
});

type Candidate = Failover.PoolCandidate;
const candidate: Candidate = {
  latestRunModel: model,
  id: ThreadId.make("thread:limited"),
  providerInstanceId: primary,
  status: "failed",
  lastErrorClass: "usage_limit",
  latestRunId: RunId.make("run:limited"),
  usageLimitResetAt: iso(30_000),
  latestRunCompletedAt: DateTime.makeUnsafe(-1_000),
  updatedAt: DateTime.makeUnsafe(-1_000),
  archivedAt: null,
  settledOverride: null,
  pendingRuntimeRequest: null,
  limitRecovery: null,
  snoozedUntil: null,
  modelSelection: { instanceId: primary, model },
};

const projections = (thread: Candidate) => ({
  getLimitRecoveryCandidates: () => Effect.succeed([thread]),
  hasRunInterruptRequest: () => Effect.succeed(false),
});

const resolve = (thread = candidate) =>
  Effect.gen(function* () {
    const hook = yield* Failover.UsageLimitFailoverHook;
    return yield* hook.resolveCommand(
      thread,
      { autoResumeLimitedThreads: true, snoozeLimitedThreads: false },
      now,
      limitRecoveryCommand,
      projections(thread),
    );
  });

const withPool = Effect.fn("UsageLimitFailoverHookTest.withPool")(function* <A, E>(
  input: {
    readonly providers?: ReadonlyArray<ServerProvider>;
    readonly sources?: ReadonlyArray<UsageLimitSourceSnapshot>;
    readonly commands?: string[];
    readonly refreshes?: string[];
  },
  test: Effect.Effect<A, E, Failover.UsageLimitFailoverHook | AccountPool.AccountPoolService>,
) {
  const fs = yield* FileSystem.FileSystem;
  const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-failover-hook-" });
  const pool = AccountPool.layer(stateDir).pipe(
    Layer.provide(
      Layer.merge(
        Layer.succeed(HostProcess.Platform, "linux"),
        Layer.succeed(ProcessRunner.ProcessRunner, {
          run: ({ args }) =>
            Effect.sync(() => {
              input.commands?.push(args.join(" "));
              return {
                stdout: "",
                stderr: "",
                code: ChildProcessSpawner.ExitCode(0),
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              };
            }),
        }),
      ),
    ),
  );
  return yield* test.pipe(
    Effect.provide(
      Failover.layer.pipe(
        Layer.provideMerge(pool),
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(HostProcess.HomeDirectory, "/fixture/home"),
            Layer.succeed(HostProcess.Environment, {}),
            Layer.mock(ProviderRegistry)({
              refreshUsageLimits: (id) =>
                Effect.sync(() => {
                  input.refreshes?.push(String(id));
                }),
              getProviders: Effect.succeed(input.providers ?? []),
              streamChanges: Stream.empty,
            }),
            Layer.mock(UsageLimitSources)({
              current: Effect.succeed(input.sources ?? []),
              streamChanges: Stream.empty,
              refreshFresh: Effect.sync(() => input.refreshes?.push("refresh")),
              refreshFreshLive: Effect.sync(() => input.refreshes?.push("refresh")),
              refresh: Effect.sync(() => input.refreshes?.push("refresh")),
            }),
          ),
        ),
      ),
    ),
  );
});

it.layer(NodeServices.layer)("usage limit failover", (it) => {
  it.effect("coalesces completed runs and only refreshes CMA for its own home", () => {
    const refreshes: string[] = [];
    return withPool(
      {
        providers: [provider(codex, primary, undefined), provider(claude, backup, undefined)],
        refreshes,
      },
      Effect.gen(function* () {
        const hook = yield* Failover.UsageLimitFailoverHook;
        yield* hook.refreshAfterRun(primary);
        yield* hook.refreshAfterRun(primary);
        yield* hook.refreshAfterRun(backup);
        expect(refreshes).toEqual(["primary", "refresh", "backup"]);
      }),
    );
  });
  it.effect("ignores stale CMA evidence and honors only an armed official reset", () =>
    withPool(
      {
        providers: [provider(codex, primary, undefined)],
        sources: cmaSources().map((source) => ({
          ...source,
          accounts: source.accounts.map((account) => ({
            ...account,
            usageLimits: { ...account.usageLimits, checkedAt: iso(-172800000) },
          })),
        })),
      },
      Effect.gen(function* () {
        expect((yield* resolve({ ...candidate, usageLimitResetAt: null })).command).toBeNull();
        expect(
          (yield* resolve({
            ...candidate,
            usageLimitResetAt: iso(-500),
            limitRecovery: {
              runId: RunId.make("run:limited"),
              autoResume: true,
              resetAt: iso(-500),
            },
          })).command,
        ).toEqual(
          limitRecoveryCommand(
            {
              ...candidate,
              usageLimitResetAt: iso(-500),
              limitRecovery: {
                runId: RunId.make("run:limited"),
                autoResume: true,
                resetAt: iso(-500),
              },
            },
            true,
            now,
          ),
        );
      }),
    ),
  );

  it.effect(
    "checks pool availability on bounded intervals and stops after a failed continuation",
    () =>
      withPool(
        {
          providers: [provider(codex, primary, undefined)],
          sources: cmaSources().map((source) => ({
            ...source,
            accounts: source.accounts.map((account) => ({
              ...account,
              usageLimits: usage(20, 9000000),
            })),
          })),
        },
        Effect.gen(function* () {
          const poolThread = {
            ...candidate,
            lastErrorClass: "provider_error" as const,
            poolUnavailable: true,
            usageLimitResetAt: null,
          };
          expect(yield* resolve(poolThread)).toEqual({ command: null, earliestWakeAt: 59000 });
          const hook = yield* Failover.UsageLimitFailoverHook;
          const check = (thread: Candidate) =>
            hook.resolveCommand(
              thread,
              { autoResumeLimitedThreads: true, snoozeLimitedThreads: false },
              60000,
              limitRecoveryCommand,
              projections(thread),
            );
          expect((yield* check(poolThread)).command?.type).toBe("message.dispatch");
          expect(
            (yield* check({ ...poolThread, continuationOfRunId: RunId.make("prior") })).command,
          ).toBeNull();
        }),
      ),
  );

  it.effect("backs off on unknown availability without duplicate checks or a blind resume", () => {
    const refreshes: string[] = [];
    return withPool(
      { providers: [provider(codex, primary, undefined)], sources: [], refreshes },
      Effect.gen(function* () {
        const hook = yield* Failover.UsageLimitFailoverHook;
        const check = (minutes: number) =>
          hook.resolveCommand(
            {
              ...candidate,
              lastErrorClass: "provider_error",
              poolUnavailable: true,
              usageLimitResetAt: null,
            },
            { autoResumeLimitedThreads: true, snoozeLimitedThreads: true },
            minutes * 60000 - 1000,
            limitRecoveryCommand,
            projections(candidate),
          );
        for (const [minute, next] of [
          [0, 1],
          [1, 6],
          [6, 21],
          [21, 51],
        ] as const) {
          const expected = { command: null, earliestWakeAt: next * 60000 - 1000 };
          expect(yield* check(minute)).toEqual(expected);
          expect(yield* check(minute)).toEqual(expected);
        }
        expect(yield* check(51)).toEqual({ command: null });
        expect(yield* check(90)).toEqual({ command: null });
        expect(refreshes).toHaveLength(4);
      }),
    );
  });
  it.effect("does not switch after Stop during quota refresh", () => {
    const commands: string[] = [];
    const refreshes: string[] = [];
    return withPool(
      {
        providers: [provider(codex, primary, undefined)],
        sources: cmaSources(),
        commands,
        refreshes,
      },
      Effect.gen(function* () {
        const hook = yield* Failover.UsageLimitFailoverHook;
        const result = yield* hook.resolveCommand(
          candidate,
          { autoResumeLimitedThreads: true, snoozeLimitedThreads: false },
          now,
          limitRecoveryCommand,
          {
            getLimitRecoveryCandidates: () => Effect.succeed([candidate]),
            hasRunInterruptRequest: () => Effect.sync(() => refreshes.length > 0),
          },
        );
        expect(refreshes).toEqual(["refresh"]);
        expect(commands).toEqual([]);
        expect(result.command).toBeNull();
      }),
    );
  });

  it.effect("switches CMA and resumes immediately even without a provider reset timestamp", () => {
    const commands: string[] = [];
    return withPool(
      {
        providers: [provider(codex, primary, usage(100, 30_000))],
        sources: cmaSources(),
        commands,
      },
      Effect.gen(function* () {
        const resolution = yield* resolve({ ...candidate, usageLimitResetAt: null });
        expect(commands).toEqual(["switch 2", "unpin"]);
        expect(resolution.command).toMatchObject({
          type: "message.dispatch",
          commandId: "limit-failover:thread:limited:run:limited",
          usageLimitContinuationOfRunId: "run:limited",
          text: "Continue where you left off. (Switched account after hitting usage limit.)",
          dispatchMode: { type: "start_immediately" },
        });
        expect(resolution.command).not.toHaveProperty("modelSelection");
        const another = yield* resolve({
          ...candidate,
          id: ThreadId.make("thread:also-limited"),
          latestRunId: RunId.make("run:also-limited"),
        });
        expect(another.command?.type).toBe("message.dispatch");
        const failedContinuation = yield* resolve({
          ...candidate,
          latestRunId: RunId.make("run:failed-continuation"),
          continuationOfRunId: RunId.make("run:limited"),
        });
        expect(failedContinuation.command).toMatchObject({
          type: "thread.metadata.update",
          limitRecovery: { resetAt: iso(30000) },
        });
        expect(commands).toEqual(["switch 2", "unpin"]);
      }),
    );
  });

  it.effect("uses the Antigravity 3p window for Claude models", () =>
    withPool(
      {
        providers: [
          provider(antigravity, primary, {
            checkedAt: iso(0),
            windows: [
              {
                id: "gemini-5h",
                kind: "session",
                label: "Gemini · 5-hour",
                usedPercent: 100,
                resetsAt: iso(30_000),
              },
              {
                id: "3p-5h",
                kind: "session",
                label: "Claude & GPT (shared) · 5-hour",
                usedPercent: 0,
                resetsAt: iso(30_000),
              },
            ],
          }),
        ],
      },
      Effect.gen(function* () {
        const resolution = yield* resolve({
          ...candidate,
          latestRunId: RunId.make("run:antigravity-claude"),
          latestRunModel: "claude-opus-5-5",
          modelSelection: { instanceId: primary, model: "claude-opus-5-5" },
        });

        expect(resolution.command).toMatchObject({
          type: "message.dispatch",
          commandId: "limit-retry:thread:limited:run:antigravity-claude",
          text: "Continue where you left off.",
        });
      }),
    ),
  );

  it.effect("retries the same account once when quota read after the failure has room", () => {
    const commands: string[] = [];
    const refreshes: string[] = [];
    const sources = (checkedAtMs: number) =>
      cmaSources().map((source) => ({
        ...source,
        accounts: source.accounts.map((account) =>
          account.id === "1"
            ? { ...account, usageLimits: { ...usage(40, 30_000), checkedAt: iso(checkedAtMs) } }
            : account,
        ),
      }));
    const program = Effect.gen(function* () {
      const retry = yield* resolve();
      expect(retry.poolDispatch).toBe("switch");
      expect(retry.command).toMatchObject({
        type: "message.dispatch",
        commandId: "limit-retry:thread:limited:run:limited",
        usageLimitContinuationOfRunId: "run:limited",
        text: "Continue where you left off.",
      });
      expect(commands).toEqual([]);
      const rearmed = yield* resolve({
        ...candidate,
        limitRecovery: {
          runId: candidate.latestRunId!,
          autoResume: true,
          resetAt: iso(now),
          requestId: CommandId.make("rearm"),
        },
      });
      expect(rearmed.command).toMatchObject({
        commandId: "limit-retry:thread:limited:run:limited:rearm",
        messageId: "limit-retry:thread:limited:run:limited:rearm",
      });
      const failedAgain = yield* resolve({
        ...candidate,
        latestRunId: RunId.make("run:retry-failed"),
        continuationOfRunId: RunId.make("run:limited"),
      });
      expect(failedAgain.command).toMatchObject({
        type: "message.dispatch",
        text: "Continue where you left off. (Switched account after hitting usage limit.)",
      });
      expect(commands).toEqual(["switch 2", "unpin"]);
      expect(refreshes).toEqual(["refresh", "refresh", "refresh"]);
    });
    const stale = Effect.gen(function* () {
      const resolution = yield* resolve();
      expect(resolution.command).toMatchObject({
        commandId: "limit-failover:thread:limited:run:limited",
      });
      const rearmed = yield* resolve({
        ...candidate,
        limitRecovery: {
          runId: candidate.latestRunId!,
          autoResume: true,
          resetAt: iso(now),
          requestId: CommandId.make("rearm"),
        },
      });
      expect(rearmed.command).toMatchObject({
        commandId: "limit-failover:thread:limited:run:limited:rearm",
        messageId: "limit-failover:thread:limited:run:limited:rearm",
      });
    });
    return Effect.all([
      withPool(
        {
          providers: [provider(codex, primary, undefined)],
          sources: sources(now),
          commands,
          refreshes,
        },
        program,
      ),
      withPool(
        { providers: [provider(codex, primary, undefined)], sources: sources(-2_000) },
        stale,
      ),
    ]);
  });

  it.effect("keeps independent Codex homes and auth overlays out of CMA routing", () => {
    const commands: string[] = [];
    const other = ProviderInstanceId.make("overlay");
    const independent = provider(codex, primary, usage(100, 30_000));
    return withPool(
      {
        providers: [
          { ...independent, runtimePaths: { homePath: "/fixture/custom", shadowHomePath: null } },
          {
            ...provider(codex, other, usage(100, 30_000)),
            runtimePaths: { homePath: cmaHome, shadowHomePath: "/fixture/overlay" },
          },
          {
            ...provider(codex, backup, usage(5, 25_000)),
            runtimePaths: { homePath: "/fixture/backup", shadowHomePath: null },
          },
        ],
        sources: cmaSources(),
        commands,
      },
      Effect.gen(function* () {
        for (const instanceId of [primary, other]) {
          const resolution = yield* resolve({
            ...candidate,
            providerInstanceId: instanceId,
            modelSelection: { instanceId, model },
            latestRunId: RunId.make(instanceId),
          });
          expect(resolution.command).toMatchObject({
            type: "message.dispatch",
            modelSelection: { instanceId: backup, model },
          });
        }
        expect(commands).toEqual([]);
      }),
    );
  });

  it.effect("leaves a changed model to ordinary timed recovery", () =>
    withPool(
      {
        providers: [
          provider(claude, primary, usage(100, 30_000)),
          provider(claude, backup, usage(5, 20_000)),
        ],
      },
      Effect.gen(function* () {
        const changed = { ...candidate, latestRunModel: "previous-model" };
        expect((yield* resolve(changed)).command).toEqual(limitRecoveryCommand(changed, true, now));
        const hook = yield* Failover.UsageLimitFailoverHook;
        const requestId = CommandId.make("explicit");
        const pending = {
          ...changed,
          limitRecovery: {
            runId: candidate.latestRunId!,
            autoResume: true,
            resetAt: iso(12_000),
            requestId,
          },
        };
        const check = (time: number) =>
          hook.resolveCommand(
            pending,
            { autoResumeLimitedThreads: false, snoozeLimitedThreads: false },
            time,
            limitRecoveryCommand,
            projections(pending),
          );
        expect((yield* check(12_000)).command).toBeNull();
        expect((yield* check(30_000)).command).toMatchObject({
          type: "message.dispatch",
          usageLimitRecoveryRequestId: requestId,
        });
        expect((yield* check(12_000)).earliestWakeAt).toBe(30_000);
      }),
    ),
  );

  it.effect("hands off to a compatible instance with the same model slug", () =>
    withPool(
      {
        providers: [
          provider(claude, primary, usage(100, 30_000)),
          provider(claude, ProviderInstanceId.make("incompatible"), usage(0, 2_000), "other-model"),
          {
            ...provider(claude, ProviderInstanceId.make("unauthenticated"), usage(0, 3_000)),
            auth: { status: "unauthenticated" },
          },
          {
            ...provider(claude, ProviderInstanceId.make("uninstalled"), usage(0, 4_000)),
            installed: false,
          },
          {
            ...provider(claude, ProviderInstanceId.make("pending"), usage(0, 5_000)),
            status: "warning",
          },
          provider(claude, backup, usage(5, 20_000)),
        ],
      },
      Effect.gen(function* () {
        const resolution = yield* resolve();
        expect(resolution.command).toMatchObject({
          type: "message.dispatch",
          modelSelection: { instanceId: backup, model },
          text: "Continue where you left off. (Switched account after hitting usage limit.)",
        });
      }),
    ),
  );

  it.effect(
    "arms the earliest eligible pool reset when every compatible account is exhausted",
    () =>
      withPool(
        {
          providers: [
            provider(claude, primary, usage(100, 30_000)),
            provider(claude, backup, usage(100, 12_000)),
            provider(
              claude,
              ProviderInstanceId.make("incompatible"),
              usage(100, 2_000),
              "other-model",
            ),
          ],
        },
        Effect.gen(function* () {
          const sooner = { ...candidate, usageLimitResetAt: iso(8_000) };
          expect((yield* resolve(sooner)).command).toEqual(limitRecoveryCommand(sooner, true, now));
          const result = yield* resolve(candidate);
          expect(result.earliestWakeAt).toBe(12_000);
          expect(result.command).toMatchObject({
            type: "thread.metadata.update",
            limitRecovery: { resetAt: iso(12_000), runId: candidate.latestRunId, autoResume: true },
          });
          const waiting = yield* resolve({
            ...candidate,
            limitRecovery: {
              resetAt: iso(12_000),
              runId: RunId.make("run:limited"),
              autoResume: true,
            },
          });
          expect(waiting).toMatchObject({ command: null, earliestWakeAt: 12_000 });
        }),
      ),
  );

  it.effect("waits through a manual snooze and keeps the next attempt idempotent", () =>
    withPool(
      {
        providers: [
          provider(claude, primary, usage(100, 30_000)),
          provider(claude, backup, usage(5, 20_000)),
        ],
      },
      Effect.gen(function* () {
        const wake = Date.parse(candidate.usageLimitResetAt!) + MAX_OVERDUE_ARM_MS + 1;
        const longSnooze = { ...candidate, snoozedUntil: DateTime.makeUnsafe(wake) };
        const { command } = yield* resolve(longSnooze);
        assert(command?.type === "thread.metadata.update" && command.limitRecovery);
        expect(
          limitRecoveryCommand(
            {
              ...longSnooze,
              limitRecovery: {
                ...command.limitRecovery,
                autoResume: command.limitRecovery.autoResume === true,
              },
            },
            true,
            wake,
          )?.type,
        ).toBe("message.dispatch");
        const thread = { ...candidate, snoozedUntil: DateTime.makeUnsafe(5_000) };
        const beforeWake = yield* resolve(thread);
        const arm =
          beforeWake.command?.type === "thread.metadata.update"
            ? beforeWake.command.limitRecovery
            : null;
        const atWake = {
          ...thread,
          limitRecovery: arm ? { ...arm, autoResume: arm.autoResume === true } : null,
        };
        const hook = yield* Failover.UsageLimitFailoverHook;
        const attempt = (candidate: Candidate) =>
          hook.resolveCommand(
            candidate,
            { autoResumeLimitedThreads: true, snoozeLimitedThreads: false },
            5_000,
            limitRecoveryCommand,
            projections(candidate),
          );
        const earlier = yield* attempt(candidate);
        const next = yield* attempt(atWake);
        expect(next.command?.type).toBe("message.dispatch");
        expect(beforeWake).toEqual({ command: null, earliestWakeAt: 5_000 });
        expect(next.command?.commandId).not.toBe(earlier.command?.commandId);
        expect((yield* attempt(thread)).command?.commandId).toBe(next.command?.commandId);
        expect(
          (yield* attempt({ ...thread, snoozedUntil: null, lastSnoozeWakeAt: thread.snoozedUntil }))
            .command?.commandId,
        ).toBe(next.command?.commandId);
      }),
    ),
  );

  it.effect("invalidates the worker stream when the pool reports quota restoration", () =>
    withPool(
      {},
      Effect.gen(function* () {
        const hook = yield* Failover.UsageLimitFailoverHook;
        const pool = yield* AccountPool.AccountPoolService;
        const pull = yield* Stream.toPull(hook.streamInvalidations);
        const next = yield* Effect.forkChild(pull, { startImmediately: true });
        yield* pool.notifyQuotaRestored(codex);
        expect(yield* Fiber.join(next)).toEqual([{ driverKind: codex }]);
      }).pipe(Effect.scoped),
    ),
  );
});
