import { POOL_RECHECK_MINUTES } from "./recovery.ts";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Option from "effect/Option";
import { CmaMode, defaultCodex } from "../cma/cmaMode.ts";
import { AccountPoolRpcError } from "@t3tools/contracts/fork/accountPool";
import { CommandId, MessageId, type RunId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type ModelSelection } from "@t3tools/contracts/modelSelection";
import { type OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import { type ServerProvider } from "@t3tools/contracts/server";
import { type ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import type {
  ProjectionLimitRecoveryCandidate,
  ProjectionStoreV2Shape,
  ProjectionStoreV2Error,
} from "../../orchestration-v2/ProjectionStore.ts";
import type { limitRecoveryCommand } from "../../orchestration-v2/usageLimitRecovery.ts";
import { windowLimitsModel } from "@t3tools/shared/usageLimits";
import { DEFAULT_TIMEOUT } from "../../processRunner.ts";
import { ProviderRegistry } from "../../provider/ProviderRegistry.ts";
import { forkParked } from "../../serverActivation.ts";
import { UsageLimitSources } from "../../usage/UsageLimitSources.ts";
import {
  antigravityModelBucketMatches,
  QUOTA_READING_FRESH_MS,
} from "@t3tools/shared/fork/usageAccountMatrix";
import { AccountPoolService } from "./AccountPoolService.ts";
import type { AccountPoolEntry } from "./accountPoolSelection.ts";

const codex = ProviderDriverKind.make("codex");
const antigravity = ProviderDriverKind.make("antigravity");

export class PoolRecoveryDispatch extends Context.Reference<
  "switch" | "pool-reset" | "pool-ready" | undefined
>("t3/fork/accountPool/PoolRecoveryDispatch", { defaultValue: () => undefined }) {}

export type PoolCandidate = ProjectionLimitRecoveryCandidate & { readonly latestRunModel: string };
type RecoveryReads = Pick<
  ProjectionStoreV2Shape,
  "getLimitRecoveryCandidates" | "hasRunInterruptRequest"
>;

interface CommandResolution {
  readonly command: OrchestrationV2Command | null;
  readonly earliestWakeAt?: number;
  readonly poolDispatch?: "switch" | "pool-reset" | "pool-ready";
}

interface RecoveryPreferences {
  readonly autoResumeLimitedThreads: boolean;
  readonly snoozeLimitedThreads: boolean;
}

export class UsageLimitFailoverHook extends Context.Service<
  UsageLimitFailoverHook,
  {
    readonly refreshAfterRun: (id: ProviderInstanceId) => Effect.Effect<void>;
    readonly streamInvalidations: Stream.Stream<unknown>;
    readonly resolveCommand: (
      thread: PoolCandidate,
      preferences: RecoveryPreferences,
      nowMs: number,
      limitRecovery: typeof limitRecoveryCommand,
      projections: RecoveryReads,
    ) => Effect.Effect<CommandResolution, ProjectionStoreV2Error>;
    readonly getAccounts: (driverKind: ProviderDriverKind) => Effect.Effect<AccountPoolEntry[]>;
    readonly pool: AccountPoolService["Service"];
  }
>()("t3/fork/accountPool/usageLimitFailoverHook") {}

const quotaWindows = (
  limits: ServerProviderUsageLimits | undefined,
  model?: string,
  driver?: ProviderDriverKind,
) =>
  (limits?.windows ?? [])
    .filter(
      (window) =>
        model === undefined ||
        ((window.modelIds === undefined || window.modelIds.includes(model)) &&
          (driver === antigravity
            ? antigravityModelBucketMatches(window.id, model)
            : windowLimitsModel(window, model))),
    )
    .map(({ kind, usedPercent, resetsAt, overageAllowed }) => ({
      ...(overageAllowed ? { overageAllowed: true } : {}),
      kind,
      usedPercent,
      ...(resetsAt === undefined ? {} : { resetsAt: Date.parse(resetsAt) }),
    }));

/** Quota measured after `since` that still has room: the failure was a transient 429, not exhaustion. */
const hasQuotaLeftSince = (
  limits: ServerProviderUsageLimits | undefined,
  since: number,
  nowMs: number,
  model: string,
  driver: ProviderDriverKind,
) => {
  if (!limits || limits.unavailable || limits.zeroSpendCap) return false;
  if (!(Date.parse(limits.checkedAt) >= since)) return false;
  const active = quotaWindows(limits, model, driver).filter(
    ({ resetsAt }) => resetsAt === undefined || resetsAt > nowMs,
  );
  return active.length > 0 && active.every(({ usedPercent }) => usedPercent < 100);
};

const verifiedQuota = (
  limits: ServerProviderUsageLimits | undefined,
  entry: AccountPoolEntry,
  now: number,
) => {
  if (!limits || limits.unavailable || limits.zeroSpendCap || !entry.windows.length) return false;
  const age = now - Date.parse(limits.checkedAt);
  return (
    // Allow half a refresh interval of clock skew between a hub and this host.
    age >= -30_000 &&
    age <= QUOTA_READING_FRESH_MS &&
    entry.windows.every((w) => w.resetsAt === undefined || w.resetsAt > now)
  );
};

const isReady = (provider: ServerProvider) =>
  provider.enabled &&
  provider.installed &&
  provider.status === "ready" &&
  provider.auth.status === "authenticated";

const instanceEntry = (provider: ServerProvider, model?: string): AccountPoolEntry => ({
  kind: "instance",
  key: `instance:${provider.instanceId}`,
  instanceId: provider.instanceId,
  label: provider.displayName ?? provider.instanceId,
  enabled: isReady(provider),
  modelSlugs: provider.models.flatMap(({ slug, aliases }) => [slug, ...(aliases ?? [])]),
  rateLimited: provider.usageLimits?.zeroSpendCap === true,
  windows: quotaWindows(provider.usageLimits, model, provider.driver),
});

const make = Effect.gen(function* () {
  const registry = yield* ProviderRegistry;
  const sources = yield* UsageLimitSources;
  const mode = Option.getOrUndefined(yield* Effect.serviceOption(CmaMode));
  const pool = yield* AccountPoolService;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const env = yield* HostProcess.Environment;
  const ambientCodexHome = env.CODEX_HOME?.trim();
  const cmaHome = path.resolve(
    ambientCodexHome ? expandHomePath(ambientCodexHome, home) : path.join(home, ".codex"),
  );
  const usesCmaHome = ({ driver, runtimePaths, instanceId }: ServerProvider) =>
    (!mode || (mode.enabled() && instanceId === defaultCodex)) &&
    driver === codex &&
    runtimePaths?.shadowHomePath === null &&
    path.relative(cmaHome, runtimePaths.homePath) === "";

  const cmaEntries = (
    snapshots: Effect.Success<typeof sources.current>,
    model?: string,
    now?: number,
  ) =>
    (mode && !mode.enabled() ? [] : snapshots)
      .filter(({ kind, error }) => kind === "cma" && error === undefined)
      .flatMap(({ accounts }) =>
        accounts.map((account): AccountPoolEntry => {
          const entry: AccountPoolEntry = {
            kind: "cma",
            key: `cma:${account.id}`,
            accountRef: account.id,
            label: account.email ?? "CMA account " + account.id,
            enabled: account.enabled !== false,
            current: account.current === true,
            rateLimited:
              account.usageLimits.unavailable !== undefined ||
              account.usageLimits.zeroSpendCap === true,
            windows: quotaWindows(account.usageLimits, model, account.driver),
          };
          return now === undefined || verifiedQuota(account.usageLimits, entry, now)
            ? entry
            : { ...entry, enabled: false };
        }),
      );

  const getAccounts = Effect.fn("UsageLimitFailoverHook.getAccounts")(function* (
    driverKind: ProviderDriverKind,
  ) {
    const providers = yield* registry.getProviders;
    const instances = providers
      .filter((provider) => provider.driver === driverKind && provider.enabled)
      .map((provider) => instanceEntry(provider));
    return driverKind === codex ? [...instances, ...cmaEntries(yield* sources.current)] : instances;
  });

  const restoredAt = new Map<AccountPoolEntry["key"], number>();
  // In memory only: a restart at worst re-reads quota or retries the same account once more.
  const checkedSlots = new Map<RunId, { slot: number; requestId: CommandId | undefined }>();

  const observesRestoration = (
    stream: Stream.Stream<
      ReadonlyArray<{
        readonly driverKind: ProviderDriverKind;
        readonly entry: AccountPoolEntry;
      }>
    >,
  ) =>
    stream.pipe(
      Stream.mapAccum(
        () => new Map<AccountPoolEntry["key"], AccountPoolEntry>(),
        (previous, observed) => {
          const next = new Map(observed.map(({ entry }) => [entry.key, entry]));
          const restored = observed.flatMap(({ driverKind, entry }) => {
            const before = previous.get(entry.key);
            if (entry.enabled === false || entry.rateLimited === true) return [];
            const recovered =
              before !== undefined &&
              (before.enabled === false ||
                before.rateLimited === true ||
                before.windows.some(
                  (window, index) =>
                    !window.overageAllowed &&
                    window.usedPercent >= 100 &&
                    (entry.windows[index]?.usedPercent ?? 100) < 100,
                ));
            const addedModel =
              entry.kind === "instance" &&
              before?.kind === "instance" &&
              entry.modelSlugs.some((model) => !before.modelSlugs.includes(model));
            return before === undefined || recovered || addedModel
              ? [{ driverKind, key: entry.key, recovered }]
              : [];
          });
          return [next, restored];
        },
      ),
      Stream.mapEffect(({ driverKind, key, recovered }) =>
        Effect.gen(function* () {
          if (recovered) restoredAt.set(key, DateTime.toEpochMillis(yield* DateTime.now));
          yield* pool.notifyQuotaRestored(driverKind);
        }),
      ),
    );

  yield* forkParked(
    Stream.runDrain(
      Stream.merge(
        observesRestoration(
          registry.streamChanges.pipe(
            Stream.map((providers) =>
              providers
                .filter((provider) => provider.enabled)
                .map((provider) => ({
                  driverKind: provider.driver,
                  entry: instanceEntry(provider),
                })),
            ),
          ),
        ),
        observesRestoration(
          sources.streamChanges.pipe(
            Stream.tap((snapshots) =>
              Effect.gen(function* () {
                const cma = cmaEntries(
                  snapshots,
                  undefined,
                  DateTime.toEpochMillis(yield* DateTime.now),
                );
                const current = cma.find((entry) => entry.current);
                if (!current || current.enabled === false || cma.length < 2) return;
                const switched = yield* pool
                  .reconcileProactiveSwitch({
                    driverKind: codex,
                    accounts: cma,
                    currentAccountKey: current.key,
                    modelSlug: "",
                  })
                  .pipe(Effect.orElseSucceed(() => ({ action: "keep" as const })));
                if (switched.action === "switched") {
                  yield* Effect.logInfo("orchestration-v2.account-pool.proactive-switch", {
                    driverKind: codex,
                    reason: switched.reason,
                    accountKey: switched.account.key,
                  });
                }
              }),
            ),
            Stream.map((snapshots) =>
              cmaEntries(snapshots).map((entry) => ({ driverKind: codex, entry })),
            ),
          ),
        ),
      ),
    ),
  );

  const resolveCommand = Effect.fn("UsageLimitFailoverHook.resolveCommand")(function* (
    thread: PoolCandidate,
    preferences: RecoveryPreferences,
    nowMs: number,
    limitRecovery: typeof limitRecoveryCommand,
    projections: RecoveryReads,
  ): Effect.fn.Return<CommandResolution, ProjectionStoreV2Error> {
    const fallback = (candidate = thread) =>
      limitRecovery(
        candidate,
        preferences.autoResumeLimitedThreads,
        nowMs,
        preferences.snoozeLimitedThreads,
      );

    const snoozedUntil =
      thread.snoozedUntil == null ? undefined : DateTime.toEpochMillis(thread.snoozedUntil);
    if (snoozedUntil !== undefined && snoozedUntil > nowMs) {
      const arm =
        thread.limitRecovery?.runId !== thread.latestRunId &&
        snoozedUntil >= Date.parse(thread.usageLimitResetAt ?? "")
          ? fallback()
          : null;
      return {
        command: arm?.type === "thread.metadata.update" ? arm : null,
        earliestWakeAt: snoozedUntil,
      };
    }

    const { latestRunId, modelSelection, limitRecovery: recovery } = thread;
    if (
      thread.status !== "failed" ||
      (thread.lastErrorClass !== "usage_limit" && !thread.poolUnavailable) ||
      latestRunId === null ||
      modelSelection === undefined ||
      thread.archivedAt !== null ||
      thread.settledOverride === "settled" ||
      thread.pendingRuntimeRequest !== null ||
      (recovery?.runId === latestRunId && !recovery.autoResume && !recovery.snooze)
    ) {
      return { command: null };
    }

    if (
      modelSelection.model !== thread.latestRunModel ||
      modelSelection.instanceId !== thread.providerInstanceId
    ) {
      const resetAt = thread.usageLimitResetAt;
      if (
        recovery?.runId === latestRunId &&
        recovery.autoResume &&
        resetAt &&
        Date.parse(recovery.resetAt) < Date.parse(resetAt)
      ) {
        const reset = Date.parse(resetAt);
        if (nowMs < reset) return { command: null, earliestWakeAt: reset };
        return {
          command: fallback({ ...thread, limitRecovery: { ...recovery, resetAt } }),
          poolDispatch: "pool-reset",
        };
      }
      return { command: fallback() };
    }
    const requestId = recovery?.runId === latestRunId ? recovery.requestId : undefined;
    if (
      thread.poolUnavailable &&
      mode &&
      !mode.enabled() &&
      modelSelection.instanceId === defaultCodex
    )
      return { command: null };
    const completedAt = DateTime.toEpochMillis(
      thread.latestRunCompletedAt ?? thread.latestRunRequestedAt ?? thread.updatedAt,
    );
    const armed = recovery?.runId === latestRunId ? Date.parse(recovery.resetAt) : undefined;
    const resume =
      recovery?.runId === latestRunId ? recovery.autoResume : preferences.autoResumeLimitedThreads;
    if (thread.poolUnavailable && (!resume || thread.continuationOfRunId !== undefined))
      return { command: null };
    if (armed !== undefined && armed > nowMs) return { command: null, earliestWakeAt: armed };
    const anchor = armed ?? completedAt;
    // After the first minute, back off by 5, 15 and 30 minutes over a short outage.
    const checks = [1, 6, 21, 51].map((minutes) => anchor + minutes * 60000);
    const next = checks.find((at) => at > nowMs);
    const poolDeadline =
      armed !== undefined && armed !== Date.parse(thread.usageLimitResetAt ?? "");
    const wait = {
      command: thread.poolUnavailable
        ? null
        : fallback(
            poolDeadline && recovery ? { ...thread, usageLimitResetAt: recovery.resetAt } : thread,
          ),
      ...(poolDeadline ? { poolDispatch: "pool-reset" as const } : {}),
      ...(next === undefined ? {} : { earliestWakeAt: next }),
    };
    if (thread.poolUnavailable && nowMs < checks[0]!) return wait;
    if (nowMs > anchor + POOL_RECHECK_MINUTES * 60000 && thread.poolUnavailable)
      return { command: null };
    const slot = checks.filter((at) => at <= nowMs).at(-1) ?? anchor;
    const previous = checkedSlots.get(latestRunId);
    const firstLook = previous?.slot !== slot || previous.requestId !== requestId;
    if (thread.poolUnavailable && !firstLook) return wait;
    let providers = yield* registry.getProviders;
    let current = providers.find((p) => p.instanceId === modelSelection.instanceId);
    if (!current) return wait;
    const driverKind = current.driver;
    if (firstLook && nowMs >= anchor) {
      checkedSlots.set(latestRunId, { slot, requestId });
      // Bound the in-memory deduplication history. Eviction only costs one extra quota read.
      if (checkedSlots.size > 1024) checkedSlots.delete(checkedSlots.keys().next().value!);
      if (usesCmaHome(current)) {
        if (!(yield* sources.refreshFresh.pipe(Effect.timeout(DEFAULT_TIMEOUT), Effect.isSuccess)))
          return wait;
      } else if (armed !== undefined || slot !== anchor) {
        yield* registry
          .refreshUsageLimits(current.instanceId, { fresh: true })
          .pipe(Effect.timeout(DEFAULT_TIMEOUT), Effect.ignore);
        providers = yield* registry.getProviders;
        current = providers.find((p) => p.instanceId === modelSelection.instanceId);
        if (!current) return wait;
      }
    }
    const snapshots = driverKind === codex ? yield* sources.current : [];
    if (usesCmaHome(current) && snapshots.some((s) => s.kind === "cma" && s.error !== undefined))
      return wait;
    const cma = cmaEntries(snapshots, modelSelection.model, nowMs);
    const currentUsesCma = usesCmaHome(current) && cma.length > 0;
    const instances = providers
      .filter((provider) => provider.driver === driverKind)
      .map((provider) => {
        const entry = instanceEntry(provider, modelSelection.model);
        return (currentUsesCma && usesCmaHome(provider)) ||
          !verifiedQuota(provider.usageLimits, entry, nowMs)
          ? { ...entry, enabled: false }
          : entry;
      });
    const currentAccount =
      (currentUsesCma ? cma.find((account) => account.current) : undefined) ??
      instanceEntry(current, modelSelection.model);
    const currentAccountKey = currentAccount.key;

    const retriedSameAccount = thread.continuationOfRunId !== undefined;
    const currentLimits = currentUsesCma
      ? snapshots
          .filter(({ kind, error }) => kind === "cma" && error === undefined)
          .flatMap(({ accounts }) => accounts)
          .find((account) => account.current === true)?.usageLimits
      : current.usageLimits;
    const confirmed =
      currentAccount.enabled !== false &&
      isReady(current) &&
      verifiedQuota(currentLimits, currentAccount, nowMs) &&
      (!currentUsesCma || currentAccount.kind === "cma") &&
      hasQuotaLeftSince(currentLimits, anchor, nowMs, modelSelection.model, driverKind);
    const currentRecovered =
      confirmed && (restoredAt.get(currentAccountKey) ?? -Infinity) > completedAt;
    if (thread.poolUnavailable && (!confirmed || !currentUsesCma)) return wait;
    if (
      resume &&
      confirmed &&
      firstLook &&
      (thread.poolUnavailable || !currentRecovered) &&
      !retriedSameAccount
    ) {
      const identity = [`limit-retry:${thread.id}:${latestRunId}`, requestId]
        .filter(Boolean)
        .join(":");
      yield* Effect.logInfo("orchestration-v2.account-pool.same-account-retry", {
        threadId: thread.id,
        accountKind: currentAccount.kind,
      });
      return {
        poolDispatch: thread.poolUnavailable ? "pool-ready" : "switch",
        command: {
          type: "message.dispatch",
          commandId: CommandId.make(identity),
          messageId: MessageId.make(identity),
          threadId: thread.id,
          usageLimitContinuationOfRunId: latestRunId,
          ...(requestId ? { usageLimitRecoveryRequestId: requestId } : {}),
          text: "Continue where you left off.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "agent",
          creationSource: "server",
        },
      };
    }

    const accounts = [
      ...instances,
      ...cma.map((account) => (currentUsesCma ? account : { ...account, enabled: false })),
    ];
    const input = { driverKind, accounts, modelSlug: modelSelection.model };
    if (resume) {
      const [current] = yield* projections.getLimitRecoveryCandidates({
        threadId: thread.id,
        includePoolFailover: true,
        now: yield* DateTime.now,
        autoResume: preferences.autoResumeLimitedThreads,
        snooze: preferences.snoozeLimitedThreads,
      });
      if (
        !Equal.equals(current, thread) ||
        (requestId === undefined &&
          (yield* projections.hasRunInterruptRequest(thread.id, latestRunId)))
      )
        return { command: null };
    }
    const result = !resume
      ? { _tag: "None" as const }
      : yield* pool
          .tryFailover({
            ...input,
            ...(currentRecovered ? {} : { currentAccountKey }),
            failureRunId: latestRunId,
            failedAt: completedAt,
            ...(thread.continuationOfRunId === undefined
              ? {}
              : { continuationOfRunId: thread.continuationOfRunId }),
          })
          .pipe(
            Effect.tapError((cause) =>
              Effect.logInfo("orchestration-v2.account-pool.failover-unavailable", {
                threadId: thread.id,
                cause,
              }),
            ),
            Effect.option,
          );

    if (result._tag === "Some" && result.value.action === "switched") {
      const { account } = result.value;
      const lastSnooze =
        snoozedUntil ??
        (thread.lastSnoozeWakeAt == null
          ? undefined
          : DateTime.toEpochMillis(thread.lastSnoozeWakeAt));
      const identity = ["limit-failover", thread.id, latestRunId, lastSnooze, requestId]
        .filter((part) => part !== undefined)
        .join(":");
      const text =
        account.key === currentAccountKey && currentRecovered
          ? "Continue where you left off."
          : "Continue where you left off. (Switched account after hitting usage limit.)";
      const target: ModelSelection | undefined =
        account.kind === "instance"
          ? { ...modelSelection, instanceId: account.instanceId }
          : undefined;
      yield* Effect.logInfo("orchestration-v2.account-pool.failover-selected", {
        threadId: thread.id,
        accountKind: account.kind,
        ...(target === undefined ? {} : { instanceId: target.instanceId }),
      });
      return {
        poolDispatch: "switch",
        command: {
          type: "message.dispatch",
          commandId: CommandId.make(identity),
          messageId: MessageId.make(identity),
          threadId: thread.id,
          usageLimitContinuationOfRunId: latestRunId,
          ...(requestId ? { usageLimitRecoveryRequestId: requestId } : {}),
          text,
          ...(target === undefined ? {} : { modelSelection: target }),
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "agent",
          creationSource: "server",
        },
      };
    }

    // The pool also uses healthy windows to clear its circuit breaker. Only exhausted windows can schedule a thread.
    const poolResetAt = yield* pool
      .computePoolWakeAt({
        ...input,
        accounts: accounts.map((account) =>
          account.windows.some((w) => !w.overageAllowed && w.usedPercent >= 100)
            ? account
            : { ...account, enabled: false },
        ),
      })
      .pipe(Effect.orElseSucceed(() => null));
    if (
      poolResetAt === null ||
      poolResetAt <= nowMs ||
      poolResetAt >= Date.parse(thread.usageLimitResetAt ?? "") ||
      (armed !== undefined && armed <= nowMs)
    ) {
      return wait;
    }
    return {
      command: fallback({
        ...thread,
        usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(poolResetAt)),
      }),
      earliestWakeAt: poolResetAt,
      poolDispatch: "pool-reset",
    };
  });

  const refreshed = new Map<ProviderInstanceId, number>();
  const refreshAfterRun = Effect.fn("UsageLimitFailoverHook.refreshAfterRun")(function* (
    id: ProviderInstanceId,
  ) {
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    // Coalesce bursts of completed runs for half of the active page refresh interval.
    if (now - (refreshed.get(id) ?? -Infinity) < 30_000) return;
    refreshed.set(id, now);
    const provider = (yield* registry.getProviders).find((p) => p.instanceId === id);
    if (!provider || !isReady(provider)) return;
    yield* registry.refreshUsageLimits(id);
    if (usesCmaHome(provider)) yield* sources.refresh;
  });
  return UsageLimitFailoverHook.of({
    refreshAfterRun,
    getAccounts,
    pool,
    resolveCommand,
    streamInvalidations: pool.poolAvailabilityChanges,
  });
});

export const layer = Layer.effect(UsageLimitFailoverHook, make);

export const accountPoolRpcHandlers = (
  hook: UsageLimitFailoverHook["Service"] | undefined,
  mode?: CmaMode["Service"],
) => {
  const call = <A, E extends { readonly message: string }>(
    run: (service: UsageLimitFailoverHook["Service"]) => Effect.Effect<A, E>,
  ) =>
    hook === undefined
      ? Effect.fail(new AccountPoolRpcError({ detail: "Account pooling is unavailable." }))
      : run(hook).pipe(
          Effect.mapError((cause) => new AccountPoolRpcError({ detail: cause.message })),
        );

  return {
    getState: ({ driverKind }: { readonly driverKind: ProviderDriverKind }) =>
      call(({ getAccounts, pool }) =>
        Effect.gen(function* () {
          const accounts = yield* getAccounts(driverKind);
          const state = yield* pool.getPoolState({ driverKind, accounts });
          if (!mode || driverKind !== codex) return state;
          const cma = yield* SubscriptionRef.get(mode.state);
          return { ...state, cma };
        }),
      ),
    pin: ({
      driverKind,
      accountKey,
    }: Pick<
      Parameters<AccountPoolService["Service"]["setAccountExcluded"]>[0],
      "driverKind" | "accountKey"
    >) =>
      call(({ getAccounts, pool }) =>
        Effect.gen(function* () {
          const account = (yield* getAccounts(driverKind)).find(
            (entry) => entry.key === accountKey && entry.enabled !== false,
          );
          if (!account)
            return yield* new AccountPoolRpcError({ detail: "Account pool entry not found." });
          yield* pool.pinAccount({ driverKind, account });
        }),
      ),
    subscribe: () =>
      hook === undefined
        ? Stream.fail(new AccountPoolRpcError({ detail: "Account pooling is unavailable." }))
        : hook.pool.streamChanges.pipe(Stream.map(() => null)),
    unpin: (input: Parameters<AccountPoolService["Service"]["unpinAccount"]>[0]) =>
      call(({ pool }) => pool.unpinAccount(input)),
    setExcluded: (input: Parameters<AccountPoolService["Service"]["setAccountExcluded"]>[0]) =>
      call(({ pool }) => pool.setAccountExcluded(input)),
    setCmaRotation: ({ enabled }: { readonly enabled: boolean }) =>
      call(({ pool }) => pool.setCmaRotationEnabled(enabled)),
  };
};
