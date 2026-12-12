import {
  ProviderDriverKind,
  UsageLimitSourceId,
  type UsageLimitSourceAccount,
  type UsageLimitSourceConsumeResetCreditInput,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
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

const cmaWindowKind = (window: CmaUsageReader.CmaUsageWindow): "session" | "weekly" => {
  if (window.windowMinutes !== undefined && window.windowMinutes > 0) {
    return window.windowMinutes >= 1_440 ? "weekly" : "session";
  }
  return window.id === "primary" ? "session" : "weekly";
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
    windows: account.quota.windows.map((window) => ({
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

const make = Effect.gen(function* () {
  const reader = yield* CmaUsageReader.CmaUsageReader;
  const accountPool = yield* Effect.serviceOption(AccountPoolService);
  const lastAttemptAtMs = yield* Ref.make<number | undefined>(undefined);
  const inFlightRef = yield* Ref.make<Option.Option<RefreshCompletion>>(Option.none());

  const read = Effect.fn("CmaUsageSource.read")(function* (
    previous: ReadonlyArray<UsageLimitSourceSnapshot>,
    fresh: boolean = false,
  ) {
    const observedAt = yield* DateTime.now;
    const observedAtMs = DateTime.toEpochMillis(observedAt);
    const cached = previous.find((source) => source.id === CMA_SOURCE_ID);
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

    const claimed = yield* Effect.uninterruptible(
      Ref.modify(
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
      ),
    );
    if (claimed.owner) {
      const run = Effect.gen(function* () {
        yield* Ref.set(lastAttemptAtMs, observedAtMs);
        const checkedAt = DateTime.formatIso(observedAt);
        const result = yield* reader.read.pipe(Effect.result);
        return result._tag === "Success"
          ? cmaSnapshot(checkedAt, result.success)
          : {
              ...cmaSnapshot(checkedAt, []),
              accounts: cached?.accounts ?? [],
              error: result.failure.message,
            };
      });
      yield* run.pipe(
        Effect.onExit((exit) =>
          Ref.set(inFlightRef, Option.none()).pipe(
            Effect.andThen(Deferred.done(claimed.completion, exit)),
          ),
        ),
        Effect.forkDetach,
      );
    }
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
    if (
      Option.isSome(accountPool) &&
      (result.outcome === "reset" || result.outcome === "alreadyRedeemed")
    ) {
      yield* accountPool.value.notifyQuotaRestored(ProviderDriverKind.make("codex"));
    }
    if (reread._tag === "Success") {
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
    read,
    consumeResetCredit,
  } satisfies UsageLimitSources.UsageLimitSourceExtension["Service"];
});

export const layer = Layer.effect(UsageLimitSources.UsageLimitSourceExtension, make);
