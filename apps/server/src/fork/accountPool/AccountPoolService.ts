import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Option from "effect/Option";
import { CmaMode } from "../cma/cmaMode.ts";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as Preferences from "./accountPoolPreferences.ts";
import {
  computePoolWakeAt,
  selectAccount,
  selectProactiveSwitch,
  type AccountPoolEntry,
} from "./accountPoolSelection.ts";
import * as Cma from "./cmaPoolAdapter.ts";

interface PoolInput {
  readonly driverKind: ProviderDriverKind;
  readonly accounts: ReadonlyArray<AccountPoolEntry>;
}

interface PoolModelInput extends PoolInput {
  readonly modelSlug: string;
}

interface TryFailoverInput extends PoolModelInput {
  readonly currentAccountKey?: AccountPoolEntry["key"];
  readonly failureRunId?: RunId;
  readonly continuationOfRunId?: RunId;
  readonly failedAt?: number;
}

type FailoverResult =
  | { readonly action: "pinned" }
  | { readonly action: "exhausted"; readonly wakeAt: number | null }
  | { readonly action: "switched"; readonly account: AccountPoolEntry };

type PoolError = Preferences.AccountPoolPreferencesError | Cma.CmaPoolError;
type PoolPreferences = Effect.Success<
  ReturnType<Preferences.AccountPoolPreferences["Service"]["get"]>
>;

interface PoolCycle {
  readonly failedByModel: Map<string, Set<AccountPoolEntry["key"]>>;
  readonly switches: Map<string, AccountPoolEntry["key"]>;
  readonly failureAccounts: Map<RunId, AccountPoolEntry["key"]>;
  readonly cmaRoutes: Map<RunId, AccountPoolEntry["key"]>;
  wakeAt: number | null;
}

interface PoolFlight {
  readonly input: TryFailoverInput;
  readonly result: Deferred.Deferred<FailoverResult, PoolError>;
  cycle?: PoolCycle;
}

interface Pool {
  readonly lock: Semaphore.Semaphore;
  cycle: PoolCycle;
  flight?: PoolFlight;
  activeInstanceId?: ProviderInstanceId;
  activeCmaAccountKey?: AccountPoolEntry["key"];
  readonly cmaLeftAt: Map<AccountPoolEntry["key"], number>;
}

const emptyCycle = (): PoolCycle => ({
  failedByModel: new Map(),
  switches: new Map(),
  failureAccounts: new Map(),
  cmaRoutes: new Map(),
  wakeAt: null,
});

const failedForModel = (cycle: PoolCycle, modelSlug: string): Set<AccountPoolEntry["key"]> => {
  const existing = cycle.failedByModel.get(modelSlug);
  if (existing) return existing;
  const created = new Set<AccountPoolEntry["key"]>();
  cycle.failedByModel.set(modelSlug, created);
  return created;
};

/** All threads share one current CMA account, which may have changed since a run failed. */
const cmaAccountAt = (pool: Pool, failedAt: number) => {
  let found: { readonly key: AccountPoolEntry["key"]; readonly leftAt: number } | undefined;
  for (const [key, leftAt] of pool.cmaLeftAt) {
    if (leftAt >= failedAt && (!found || leftAt < found.leftAt)) found = { key, leftAt };
  }
  return found?.key;
};

export class AccountPoolService extends Context.Service<
  AccountPoolService,
  {
    // Instance targets are applied separately by each thread's continuation.
    readonly resetCmaCycle?: Effect.Effect<void>;
    readonly tryFailover: (input: TryFailoverInput) => Effect.Effect<FailoverResult, PoolError>;
    readonly reconcileProactiveSwitch: (
      input: PoolModelInput & { readonly currentAccountKey: AccountPoolEntry["key"] },
    ) => Effect.Effect<
      | { readonly action: "keep" }
      | {
          readonly action: "switched";
          readonly reason: "session_used_up" | "session_restored";
          readonly account: AccountPoolEntry;
        },
      PoolError
    >;
    readonly computePoolWakeAt: (
      input: PoolModelInput,
    ) => Effect.Effect<number | null, Preferences.AccountPoolPreferencesError>;
    readonly notifyQuotaRestored: (driverKind: ProviderDriverKind) => Effect.Effect<void>;
    readonly poolAvailabilityChanges: Stream.Stream<{ readonly driverKind: ProviderDriverKind }>;
    readonly pinAccount: (input: {
      readonly driverKind: ProviderDriverKind;
      readonly account: AccountPoolEntry;
    }) => Effect.Effect<void, PoolError>;
    readonly unpinAccount: (input: {
      readonly driverKind: ProviderDriverKind;
      readonly expectedAccountKey?: AccountPoolEntry["key"];
    }) => Effect.Effect<void, PoolError>;
    readonly streamChanges: Stream.Stream<void>;
    readonly setAccountExcluded: (input: {
      readonly driverKind: ProviderDriverKind;
      readonly accountKey: AccountPoolEntry["key"];
      readonly excluded: boolean;
    }) => Effect.Effect<void, PoolError>;
    readonly getPoolState: (input: PoolInput) => Effect.Effect<
      PoolPreferences & {
        readonly accounts: ReadonlyArray<AccountPoolEntry>;
        readonly cmaRotationEnabled: boolean | null;
      },
      Preferences.AccountPoolPreferencesError
    >;
    readonly setCmaRotationEnabled: (enabled: boolean) => Effect.Effect<void, Cma.CmaPoolError>;
  }
>()("t3/fork/accountPool/AccountPoolService") {}

const make = Effect.gen(function* () {
  const scope = yield* Effect.scope;
  const preferences = yield* Preferences.AccountPoolPreferences;
  const mode = Option.getOrUndefined(yield* Effect.serviceOption(CmaMode));
  const active = () => mode?.enabled() ?? true;
  const visiblePreferences = (driver: ProviderDriverKind) =>
    preferences.get(driver).pipe(
      Effect.map((saved) =>
        active()
          ? saved
          : {
              ...(saved.pinnedAccountKey && !saved.pinnedAccountKey.startsWith("cma:")
                ? { pinnedAccountKey: saved.pinnedAccountKey }
                : {}),
              excludedAccountKeys: saved.excludedAccountKeys.filter(
                (key) => !key.startsWith("cma:"),
              ),
            },
      ),
    );
  const cma = yield* Cma.CmaPoolAdapter;
  const availability = yield* Effect.acquireRelease(
    PubSub.unbounded<{ readonly driverKind: ProviderDriverKind }>(),
    PubSub.shutdown,
  );
  const changes = yield* Effect.acquireRelease(PubSub.sliding<void>(1), PubSub.shutdown);
  const streamChanges = Stream.unwrap(
    PubSub.subscribe(changes).pipe(
      Effect.map((subscription) =>
        Stream.concat(Stream.succeed(undefined), Stream.fromSubscription(subscription)),
      ),
    ),
  );
  const pools = new Map<ProviderDriverKind, Pool>();

  const getPool = (driverKind: ProviderDriverKind): Pool => {
    const existing = pools.get(driverKind);
    if (existing) return existing;
    const pool: Pool = {
      lock: Semaphore.makeUnsafe(1),
      cycle: emptyCycle(),
      cmaLeftAt: new Map(),
    };
    pools.set(driverKind, pool);
    return pool;
  };

  const restoreQuota = Effect.fn("AccountPoolService.restoreQuota")(function* (
    driverKind: ProviderDriverKind,
    pool: Pool,
  ) {
    pool.cycle = emptyCycle();
    yield* PubSub.publish(availability, { driverKind });
    yield* PubSub.publish(changes, undefined);
  }, Effect.uninterruptible);

  const notifyQuotaRestored = Effect.fn("AccountPoolService.notifyQuotaRestored")(function* (
    driverKind: ProviderDriverKind,
  ) {
    const pool = getPool(driverKind);
    yield* pool.lock.withPermit(restoreQuota(driverKind, pool));
  });

  const readSelectionInput = Effect.fn("AccountPoolService.readSelectionInput")(function* (
    input: PoolModelInput,
  ) {
    const saved = yield* visiblePreferences(input.driverKind);
    const now = yield* Clock.currentTimeMillis;
    return {
      accounts: input.accounts,
      modelSlug: input.modelSlug,
      now,
      ...(saved.pinnedAccountKey !== undefined ? { pinnedAccountKey: saved.pinnedAccountKey } : {}),
      excludedAccountKeys: new Set(saved.excludedAccountKeys),
    };
  });

  const getWakeAt = Effect.fn("AccountPoolService.computePoolWakeAt")(function* (
    input: PoolModelInput,
  ) {
    const pool = getPool(input.driverKind);
    return yield* pool.lock.withPermit(
      Effect.map(readSelectionInput(input), (selection) =>
        computePoolWakeAt({
          ...selection,
          failedAccountKeys: pool.cycle.failedByModel.get(input.modelSlug) ?? new Set(),
        }),
      ),
    );
  });

  const recordActiveInstance = Effect.fn("AccountPoolService.recordActiveInstance")(function* (
    pool: Pool,
    account: AccountPoolEntry,
  ) {
    const instanceId = account.kind === "instance" ? account.instanceId : undefined;
    if (pool.activeInstanceId === instanceId) return;
    if (instanceId === undefined) delete pool.activeInstanceId;
    else pool.activeInstanceId = instanceId;
    yield* PubSub.publish(changes, undefined);
  });

  const recordCmaSwitch = Effect.fn("AccountPoolService.recordCmaSwitch")(function* (
    pool: Pool,
    from: AccountPoolEntry["key"] | undefined,
    to: AccountPoolEntry["key"],
  ) {
    if (from?.startsWith("cma:") && from !== to) {
      pool.cmaLeftAt.set(from, yield* Clock.currentTimeMillis);
    }
    pool.activeCmaAccountKey = to;
  });

  const attempt = Effect.fn("AccountPoolService.attempt")(function* (
    pool: Pool,
    flight: PoolFlight,
  ): Effect.fn.Return<FailoverResult, PoolError> {
    const { input } = flight;
    const selectionInput = yield* readSelectionInput(input);
    if (pool.cycle.wakeAt !== null && selectionInput.now >= pool.cycle.wakeAt) {
      pool.cycle = emptyCycle();
    }

    flight.cycle = pool.cycle;
    const previousCmaAccount =
      input.currentAccountKey !== undefined && input.continuationOfRunId !== undefined
        ? pool.cycle.cmaRoutes.get(input.continuationOfRunId)
        : undefined;
    const priorFailure =
      input.failureRunId === undefined
        ? undefined
        : pool.cycle.failureAccounts.get(input.failureRunId);
    const replaced =
      input.failedAt !== undefined && input.currentAccountKey?.startsWith("cma:")
        ? cmaAccountAt(pool, input.failedAt)
        : undefined;
    const current =
      input.currentAccountKey === undefined
        ? undefined
        : (priorFailure ?? previousCmaAccount ?? replaced ?? input.currentAccountKey);
    const failed = failedForModel(pool.cycle, input.modelSlug);
    const cmaSwitchKey = `${current?.length ?? 0}:${current ?? ""}`;
    const switchKey = `${cmaSwitchKey}\0${input.modelSlug}`;
    if (current !== undefined) {
      failed.add(current);
      if (input.failureRunId !== undefined)
        pool.cycle.failureAccounts.set(input.failureRunId, current);
      for (const [source, target] of pool.cycle.switches) {
        if (
          target === current &&
          (source === cmaSwitchKey || source.endsWith(`\0${input.modelSlug}`))
        ) {
          pool.cycle.switches.delete(source);
        }
      }
    }
    const previous =
      input.failureRunId === undefined
        ? undefined
        : replaced !== undefined && current !== input.currentAccountKey
          ? input.currentAccountKey
          : (pool.cycle.switches.get(switchKey) ?? pool.cycle.switches.get(cmaSwitchKey));
    const target = input.accounts.find(({ key }) => key === previous);
    const selection = { ...selectionInput, failedAccountKeys: failed };
    if (
      target &&
      (target.kind !== "cma" || target.key === pool.activeCmaAccountKey) &&
      !selection.accounts.some(({ key }) => key === selection.pinnedAccountKey) &&
      selectAccount({ ...selection, accounts: [target] }).action === "switch"
    ) {
      if (target.kind === "cma" && input.failureRunId !== undefined) {
        pool.cycle.cmaRoutes.set(input.failureRunId, target.key);
      }
      yield* recordActiveInstance(pool, target);
      return { action: "switched", account: target };
    }
    const selected = selectAccount(selection);
    if (selected.action === "pinned") return selected;
    if (selected.action === "exhausted") {
      if (selected.wakeAt !== null) {
        pool.cycle.wakeAt = Math.min(pool.cycle.wakeAt ?? selected.wakeAt, selected.wakeAt);
      }
      return selected;
    }

    const { account } = selected;
    if (account.kind === "cma") {
      yield* cma.switchAccount(account.accountRef).pipe(
        Effect.tapError((error) =>
          error.accountSwitched
            ? preferences
                .update(input.driverKind, (saved) => ({
                  ...saved,
                  pinnedAccountKey: account.key,
                }))
                .pipe(Effect.andThen(PubSub.publish(changes, undefined)))
            : Effect.void,
        ),
      );
      yield* recordCmaSwitch(pool, input.currentAccountKey, account.key);
    }
    yield* recordActiveInstance(pool, account);
    if (input.failureRunId !== undefined) {
      if (account.kind === "cma") pool.cycle.cmaRoutes.set(input.failureRunId, account.key);
      pool.cycle.switches.set(account.kind === "cma" ? cmaSwitchKey : switchKey, account.key);
    }
    return { action: "switched", account };
  });

  const beginFlight = Effect.fn("AccountPoolService.beginFlight")(function* (
    pool: Pool,
    input: TryFailoverInput,
  ) {
    if (pool.flight) return pool.flight;
    const result = Deferred.makeUnsafe<FailoverResult, PoolError>();
    const flight: PoolFlight = { input, result };
    pool.flight = flight;
    // A caller can cancel while other threads still need the shared switch result.
    yield* pool.lock.withPermit(attempt(pool, flight)).pipe(
      Effect.onExit((exit) =>
        Effect.sync(() => {
          delete pool.flight;
        }).pipe(Effect.andThen(Deferred.done(result, exit))),
      ),
      Effect.interruptible,
      Effect.forkIn(scope),
    );
    return flight;
  }, Effect.uninterruptible);

  const tryFailover = Effect.fn("AccountPoolService.tryFailover")(function* (
    input: TryFailoverInput,
  ): Effect.fn.Return<FailoverResult, PoolError> {
    const pool = getPool(input.driverKind);
    while (true) {
      const flight = yield* beginFlight(pool, input);
      if (flight.input === input) return yield* Deferred.await(flight.result);
      const result = yield* Effect.result(Deferred.await(flight.result));
      const sameAccount =
        flight.input.currentAccountKey === input.currentAccountKey &&
        flight.input.continuationOfRunId === input.continuationOfRunId;
      const sameFailure = sameAccount && flight.input.modelSlug === input.modelSlug;

      if (result._tag === "Failure") {
        if (sameFailure) return yield* result.failure;
        continue;
      }
      if (!sameAccount || flight.cycle !== pool.cycle) continue;
      if (result.success.action === "pinned" || result.success.action === "exhausted") {
        if (sameFailure) return result.success;
        continue;
      }

      const selectedKey = result.success.account.key;
      const target = input.accounts.find(({ key }) => key === selectedKey);
      if (!target || target.key === input.currentAccountKey) continue;
      const now = yield* Clock.currentTimeMillis;
      const failedForThisModel = failedForModel(pool.cycle, input.modelSlug);
      const usable = selectAccount({
        accounts: [target],
        modelSlug: input.modelSlug,
        now,
        failedAccountKeys: failedForThisModel,
      });
      if (usable.action === "switch") {
        if (flight.cycle === pool.cycle) {
          if (input.currentAccountKey !== undefined) {
            const failed =
              flight.input.failureRunId === undefined
                ? input.currentAccountKey
                : (pool.cycle.failureAccounts.get(flight.input.failureRunId) ??
                  input.currentAccountKey);
            failedForThisModel.add(failed);
            if (input.failureRunId !== undefined) {
              pool.cycle.failureAccounts.set(input.failureRunId, failed);
            }
          }
          if (target.kind === "cma" && input.failureRunId !== undefined) {
            pool.cycle.cmaRoutes.set(input.failureRunId, target.key);
          }
        }
        return { action: "switched", account: target };
      }
    }
  });

  const pinAccount = Effect.fn("AccountPoolService.pinAccount")(function* ({
    driverKind,
    account,
  }: Parameters<AccountPoolService["Service"]["pinAccount"]>[0]) {
    const pool = getPool(driverKind);
    yield* pool.lock.withPermit(
      Effect.gen(function* () {
        const before = yield* preferences.get(driverKind);
        if (before.pinnedAccountKey === account.key) return;

        yield* preferences.update(driverKind, (saved) => ({
          ...saved,
          pinnedAccountKey: account.key,
        }));
        const setPin =
          account.kind === "cma"
            ? cma.pinAccount(account.accountRef)
            : active() && before.pinnedAccountKey?.startsWith("cma:")
              ? cma.unpinAccount()
              : Effect.void;
        yield* setPin.pipe(Effect.tapError(() => preferences.update(driverKind, () => before)));
        if (account.kind === "cma") {
          yield* recordCmaSwitch(pool, pool.activeCmaAccountKey, account.key);
        }
        yield* PubSub.publish(availability, { driverKind });
        yield* PubSub.publish(changes, undefined);
      }).pipe(Effect.uninterruptible),
    );
  });

  const unpinAccount = Effect.fn("AccountPoolService.unpinAccount")(function* ({
    driverKind,
    expectedAccountKey,
  }: Parameters<AccountPoolService["Service"]["unpinAccount"]>[0]) {
    const pool = getPool(driverKind);
    yield* pool.lock.withPermit(
      Effect.gen(function* () {
        const before = yield* preferences.get(driverKind);
        if (expectedAccountKey !== undefined && before.pinnedAccountKey !== expectedAccountKey)
          return;

        if (before.pinnedAccountKey === undefined) {
          if (driverKind !== "codex") return;
          yield* cma.unpinAccount();
        } else {
          yield* preferences.update(driverKind, (saved) => ({
            excludedAccountKeys: saved.excludedAccountKeys,
          }));
          if (before.pinnedAccountKey.startsWith("cma:")) {
            yield* cma
              .unpinAccount()
              .pipe(Effect.tapError(() => preferences.update(driverKind, () => before)));
          }
        }
        yield* restoreQuota(driverKind, pool);
      }).pipe(Effect.uninterruptible),
    );
  });

  const setAccountExcluded = Effect.fn("AccountPoolService.setAccountExcluded")(function* ({
    driverKind,
    accountKey,
    excluded,
  }: Parameters<AccountPoolService["Service"]["setAccountExcluded"]>[0]) {
    const pool = getPool(driverKind);
    yield* pool.lock.withPermit(
      Effect.gen(function* () {
        const saved = yield* preferences.get(driverKind);
        if (!active() && accountKey.startsWith("cma:"))
          return yield* new Cma.CmaPoolError({ operation: "switch", reason: "disabled" });
        if (saved.excludedAccountKeys.includes(accountKey) === excluded) return;
        yield* preferences.update(driverKind, (current) => ({
          ...current,
          excludedAccountKeys: excluded
            ? [...current.excludedAccountKeys, accountKey]
            : current.excludedAccountKeys.filter((key) => key !== accountKey),
        }));
        if (excluded) {
          yield* PubSub.publish(availability, { driverKind });
          yield* PubSub.publish(changes, undefined);
        } else {
          yield* restoreQuota(driverKind, pool);
        }
      }).pipe(Effect.uninterruptible),
    );
  });

  const getPoolState = Effect.fn("AccountPoolService.getPoolState")(function* (input: PoolInput) {
    const pool = getPool(input.driverKind);
    const { saved, activeInstanceId } = yield* pool.lock.withPermit(
      Effect.map(visiblePreferences(input.driverKind), (saved) => ({
        saved,
        activeInstanceId: pool.activeInstanceId,
      })),
    );
    const excluded = new Set(saved.excludedAccountKeys);
    const cmaRotationEnabled = input.accounts.some((account) => account.kind === "cma")
      ? yield* cma.readRotationStatus().pipe(
          Effect.map(({ enabled }) => enabled),
          Effect.orElseSucceed(() => null),
        )
      : null;
    return {
      ...saved,
      accounts: input.accounts.map((account) => ({
        ...account,
        ...(account.kind === "instance"
          ? { current: account.instanceId === activeInstanceId }
          : {}),
        excluded: account.excluded === true || excluded.has(account.key),
      })),
      cmaRotationEnabled,
    };
  });

  const reconcileProactiveSwitch = Effect.fn("AccountPoolService.reconcileProactiveSwitch")(
    function* (input: PoolModelInput & { readonly currentAccountKey: AccountPoolEntry["key"] }) {
      const pool = getPool(input.driverKind);
      return yield* pool.lock.withPermit(
        Effect.gen(function* () {
          const selectionInput = yield* readSelectionInput(input);
          const decision = selectProactiveSwitch({
            ...selectionInput,
            currentAccountKey: input.currentAccountKey,
            failedAccountKeys: pool.cycle.failedByModel.get(input.modelSlug) ?? new Set(),
          });
          if (decision.action !== "switch") return { action: "keep" as const };
          const { account, reason } = decision;
          if (account.kind === "cma") {
            yield* cma.switchAccount(account.accountRef);
            yield* recordCmaSwitch(pool, input.currentAccountKey, account.key);
            yield* PubSub.publish(changes, undefined);
          } else {
            yield* recordActiveInstance(pool, account);
          }
          return { action: "switched" as const, reason, account };
        }),
      );
    },
  );

  return AccountPoolService.of({
    resetCmaCycle: Effect.gen(function* () {
      for (const [driver, pool] of pools)
        if (driver === "codex")
          yield* pool.lock.withPermit(
            Effect.sync(() => {
              pool.cycle = emptyCycle();
              delete pool.activeCmaAccountKey;
              pool.cmaLeftAt.clear();
            }),
          );
    }),
    tryFailover,
    reconcileProactiveSwitch,
    computePoolWakeAt: getWakeAt,
    notifyQuotaRestored,
    poolAvailabilityChanges: Stream.fromPubSub(availability),
    streamChanges: mode
      ? Stream.merge(
          streamChanges,
          SubscriptionRef.changes(mode.state).pipe(Stream.map(() => undefined)),
        )
      : streamChanges,
    pinAccount,
    unpinAccount,
    setAccountExcluded,
    getPoolState,
    setCmaRotationEnabled: Effect.fn("AccountPoolService.setCmaRotationEnabled")(function* (
      enabled: boolean,
    ) {
      yield* cma.setRotationEnabled(enabled);
      yield* PubSub.publish(changes, undefined);
    }),
  });
});

export const layer = (stateDir: string) =>
  Layer.effect(AccountPoolService, make).pipe(
    Layer.provideMerge(Cma.layer),
    Layer.provide(Preferences.layer(stateDir)),
  );
