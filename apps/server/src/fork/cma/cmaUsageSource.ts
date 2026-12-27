import { CmaMode } from "./cmaMode.ts";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  type ServerProviderUsageWindow,
  type UsageLimitSourceAccount,
  type UsageLimitSourceConsumeResetCreditInput,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts/providerUsageLimits";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import * as UsageLimitSources from "../../usage/UsageLimitSources.ts";
import { AccountPoolService } from "../accountPool/AccountPoolService.ts";
import * as CmaUsageReader from "./cmaUsageReader.ts";

const CMA_SOURCE_ID = UsageLimitSourceId.make("cma");
const CMA_REFRESH_MIN_AGE_MS = Duration.toMillis(Duration.minutes(1));

const cmaWindowKind = ({
  windowMinutes,
}: CmaUsageReader.CmaUsageWindow): ServerProviderUsageWindow["kind"] => {
  if (windowMinutes === undefined) return "other";
  if (windowMinutes >= 43_200) return "monthly";
  return windowMinutes >= 10_080 ? "weekly" : "session";
};

const cmaAccount = (
  account: CmaUsageReader.CmaUsageAccount,
  observedAt: string,
): UsageLimitSourceAccount => ({
  id: account.id,
  driver: ProviderDriverKind.make("codex"),
  ...(account.email ? { email: account.email } : {}),
  ...(account.workspaceId ? { workspaceId: account.workspaceId } : {}),
  ...(account.plan ? { plan: account.plan } : {}),
  enabled: account.enabled,
  ...(account.current === undefined ? {} : { current: account.current }),
  ...(account.subscription ? { subscription: account.subscription } : {}),
  usageLimits: {
    checkedAt: account.quota.checkedAt ?? observedAt,
    windows: (account.quota.checkedAt ? account.quota.windows : []).map((window) => ({
      id: window.id,
      kind: cmaWindowKind(window),
      label: window.label,
      usedPercent: window.usedPercent,
      ...(window.resetsAt ? { resetsAt: window.resetsAt } : {}),
      ...(window.windowMinutes === undefined ? {} : { windowDurationMins: window.windowMinutes }),
    })),
    ...(account.resetCredits ? { resetCredits: account.resetCredits } : {}),
    ...(account.error || !account.quota.checkedAt
      ? {
          unavailable: {
            reason: "probeFailed" as const,
            message: account.error ?? "Quota measurement time unavailable.",
          },
        }
      : {}),
  },
});

const cmaSnapshot = (
  checkedAt: string,
  accounts: ReadonlyArray<CmaUsageReader.CmaUsageAccount>,
): UsageLimitSourceSnapshot => ({
  id: CMA_SOURCE_ID,
  kind: "cma",
  label: "CMA",
  checkedAt,
  accounts: accounts.map((account) => cmaAccount(account, checkedAt)),
});

type RefreshCompletion = Deferred.Deferred<UsageLimitSourceSnapshot>;

const snapshotFile = Schema.fromJsonString(UsageLimitSourceSnapshot);
const makeStorage = Effect.fn("CmaUsageSource.makeStorage")(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = path.join(stateDir, "fork", "cma-usage.json");
  const mode = Option.getOrUndefined(yield* Effect.serviceOption(CmaMode));
  const cached =
    mode && !mode.enabled()
      ? undefined
      : yield* fs.readFileString(filePath).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(snapshotFile)),
          Effect.orElseSucceed(() => undefined),
        );
  const now = DateTime.toEpochMillis(yield* DateTime.now);
  const initial =
    cached?.id === CMA_SOURCE_ID && cached.kind === "cma"
      ? cmaSnapshotFromCache(cached, now)
      : undefined;
  const save = Effect.fn("CmaUsageSource.save")(function* (snapshot: UsageLimitSourceSnapshot) {
    const contents = yield* Schema.encodeEffect(snapshotFile)({
      ...snapshot,
      accounts: snapshot.accounts.map(({ id, driver, email, workspaceId, usageLimits }) => ({
        id,
        driver,
        email,
        workspaceId,
        usageLimits: { checkedAt: usageLimits.checkedAt, windows: usageLimits.windows },
      })),
    });
    yield* writeFileStringAtomically({ filePath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
  }, Effect.ignore());
  return { initial, save };
});

function cmaSnapshotFromCache(
  snapshot: UsageLimitSourceSnapshot,
  now: number,
): UsageLimitSourceSnapshot {
  return {
    ...cmaSnapshot(snapshot.checkedAt, []),
    accounts: snapshot.accounts
      .filter(({ driver, usageLimits }) => {
        const age = now - Date.parse(usageLimits.checkedAt);
        return driver === "codex" && age >= 0 && age < 86400000 && usageLimits.windows.length > 0;
      })
      .map(({ id, driver, email, workspaceId, usageLimits }) => ({
        id,
        driver,
        email,
        workspaceId,
        enabled: false,
        usageLimits: {
          checkedAt: usageLimits.checkedAt,
          windows: usageLimits.windows,
          unavailable: { reason: "probeFailed", message: "Cached quota. Checking account status." },
        },
      })),
  };
}

const make = Effect.fn("CmaUsageSource.make")(function* (
  storage?: Effect.Success<ReturnType<typeof makeStorage>>,
) {
  const mode = Option.getOrUndefined(yield* Effect.serviceOption(CmaMode));
  const reader = yield* CmaUsageReader.CmaUsageReader;
  const accountPool = yield* Effect.serviceOption(AccountPoolService);
  const lastAttemptAtMs = yield* Ref.make<number | undefined>(undefined);
  const inFlightRef = yield* Ref.make<Option.Option<RefreshCompletion>>(Option.none());

  const read = Effect.fn("CmaUsageSource.read")(function* (
    previous: ReadonlyArray<UsageLimitSourceSnapshot>,
    fresh: boolean = false,
    progress?: (snapshot: UsageLimitSourceSnapshot) => Effect.Effect<void>,
    live = false,
  ) {
    const observedAt = yield* DateTime.now;
    const observedAtMs = DateTime.toEpochMillis(observedAt);
    const cached = previous.find((source) => source.id === CMA_SOURCE_ID);
    let latest = cached;
    const merge = (snapshot: UsageLimitSourceSnapshot) => {
      latest = latest
        ? (UsageLimitSources.keepLastGoodReadings([latest], [snapshot])[0] ?? snapshot)
        : snapshot;
      return latest;
    };
    const lastAttempt = yield* Ref.get(lastAttemptAtMs);
    if (
      !fresh &&
      cached !== undefined &&
      cached.error === undefined &&
      lastAttempt !== undefined &&
      observedAtMs - lastAttempt < CMA_REFRESH_MIN_AGE_MS
    ) {
      return [cached] as const;
    }

    const claimed = yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const claimed = yield* Ref.modify(
          inFlightRef,
          (
            inFlight,
          ): readonly [
            { readonly owner: boolean; readonly completion: RefreshCompletion },
            Option.Option<RefreshCompletion>,
          ] => {
            if (Option.isSome(inFlight)) {
              return [{ owner: false, completion: inFlight.value }, inFlight];
            }
            const completion = Deferred.makeUnsafe<UsageLimitSourceSnapshot>();
            return [{ owner: true, completion }, Option.some(completion)];
          },
        );
        if (claimed.owner) {
          const run = Effect.gen(function* () {
            yield* Ref.set(lastAttemptAtMs, observedAtMs);
            const checkedAt = DateTime.formatIso(observedAt);
            const result = yield* reader
              .readProgress(
                live,
                (accounts) => progress?.(merge(cmaSnapshot(checkedAt, accounts))) ?? Effect.void,
              )
              .pipe(Effect.result);
            if (result._tag === "Success") {
              const snapshot = merge(cmaSnapshot(checkedAt, result.success));
              if (storage) yield* storage.save(snapshot);
              return snapshot;
            }
            if (result.failure.kind === "throttled" && cached !== undefined) return cached;
            return {
              ...cmaSnapshot(checkedAt, []),
              accounts: latest?.accounts ?? [],
              error: result.failure.message,
            };
          });
          yield* restore(run).pipe(
            Effect.onExit((exit) =>
              Ref.set(inFlightRef, Option.none()).pipe(
                Effect.andThen(Deferred.done(claimed.completion, exit)),
              ),
            ),
            Effect.forkChild,
          );
        }
        return claimed;
      }),
    );
    return [yield* Deferred.await(claimed.completion)] as const;
  });

  const consumeResetCredit = Effect.fn("CmaUsageSource.consumeResetCredit")(function* (
    input: UsageLimitSourceConsumeResetCreditInput,
  ) {
    if (input.sourceId !== CMA_SOURCE_ID) return Option.none();
    const result = yield* reader.redeemResetCredit(input.accountId);
    const observedAt = yield* DateTime.now;
    const observedAtMs = DateTime.toEpochMillis(observedAt);
    yield* Ref.set(lastAttemptAtMs, observedAtMs);
    const checkedAt = DateTime.formatIso(observedAt);
    const reread = yield* reader.read.pipe(Effect.result);
    if (reread._tag === "Success") {
      if (storage) yield* storage.save(cmaSnapshot(checkedAt, reread.success));
      return Option.some({
        result,
        snapshot: cmaSnapshot(checkedAt, reread.success),
      });
    }
    return Option.some({
      result:
        result.outcome === "reset" || result.outcome === "alreadyRedeemed"
          ? {
              ...result,
              warning:
                "Credit redeemed, but CMA usage could not be refreshed immediately. Pull to refresh in a moment.",
            }
          : result,
      snapshot: {
        ...cmaSnapshot(checkedAt, []),
        error: reread.failure.message,
      },
    });
  });

  return {
    initial: mode && !mode.enabled() ? undefined : storage?.initial,
    read: mode
      ? (...args) =>
          mode.cli.withPermits(1)(
            Effect.suspend(() =>
              mode.enabled()
                ? read(...args)
                : Effect.succeed([] as ReadonlyArray<UsageLimitSourceSnapshot>),
            ),
          )
      : read,
    consumeResetCredit: Effect.fn("CmaUsageSource.redeem")(function* (
      input: UsageLimitSourceConsumeResetCreditInput,
    ) {
      const outcome = yield* mode
        ? mode.cli.withPermits(1)(
            Effect.suspend(() => (mode.enabled() ? consumeResetCredit(input) : Effect.succeedNone)),
          )
        : consumeResetCredit(input);
      if (
        Option.isSome(accountPool) &&
        Option.isSome(outcome) &&
        (!mode || mode.enabled()) &&
        (outcome.value.result.outcome === "reset" ||
          outcome.value.result.outcome === "alreadyRedeemed")
      ) {
        yield* accountPool.value.notifyQuotaRestored(ProviderDriverKind.make("codex"));
      }
      return outcome;
    }),
  } satisfies UsageLimitSources.UsageLimitSourceExtension["Service"];
});

export const layer = Layer.effect(UsageLimitSources.UsageLimitSourceExtension, make());
export const layerWithCache = (stateDir: string) =>
  Layer.effect(
    UsageLimitSources.UsageLimitSourceExtension,
    makeStorage(stateDir).pipe(Effect.flatMap(make)),
  );
