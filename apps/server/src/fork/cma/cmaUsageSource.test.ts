import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { ProviderDriverKind, UsageLimitSourceId } from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient } from "effect/http";

import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as UsageLimitSources from "../../usage/UsageLimitSources.ts";
import * as CmaUsageReader from "./cmaUsageReader.ts";
import { AccountPoolService } from "../accountPool/AccountPoolService.ts";
import * as CmaUsageSource from "./cmaUsageSource.ts";

const account = {
  id: "account-a",
  enabled: true,
  resetCredits: {
    availableCount: 2,
    nextExpiresAt: "2026-12-13T05:28:43.000Z",
  },
  quota: {
    checkedAt: "2026-11-21T00:00:00.000Z",
    windows: [{ id: "primary" as const, label: "5-hour", usedPercent: 12 }],
  },
};

const readerLayer = (
  read: CmaUsageReader.CmaUsageReader["Service"]["read"],
  redeemResetCredit: CmaUsageReader.CmaUsageReader["Service"]["redeemResetCredit"] = () =>
    Effect.succeed({ outcome: "reset" }),
) => Layer.mock(CmaUsageReader.CmaUsageReader)({ read, redeemResetCredit });

it.effect("shares a CMA CLI read across concurrent extension calls", () => {
  let reads = 0;
  return Effect.gen(function* () {
    const extension = yield* UsageLimitSources.UsageLimitSourceExtension;
    const [first, second] = yield* Effect.all([extension.read([]), extension.read([])], {
      concurrency: 2,
    });
    expect(reads).toBe(1);
    expect(first[0]?.id).toBe("cma");
    expect(second[0]?.id).toBe("cma");
    yield* extension.read(first);
    expect(reads).toBe(1);
    yield* extension.read(first, true);
    expect(reads).toBe(2);
  }).pipe(
    Effect.provide(
      CmaUsageSource.layer.pipe(
        Layer.provide(
          readerLayer(
            Effect.sync(() => {
              reads += 1;
              return [account];
            }),
          ),
        ),
      ),
    ),
  );
});

it.effect("feeds a CMA snapshot through the official usage source hook", () =>
  Effect.gen(function* () {
    const sources = yield* UsageLimitSources.make;
    yield* sources.refresh;
    const snapshot = (yield* sources.current).find((source) => source.kind === "cma");
    expect(snapshot).toMatchObject({
      id: "cma",
      accounts: [
        {
          id: "account-a",
          driver: ProviderDriverKind.make("codex"),
          usageLimits: {
            resetCredits: {
              availableCount: 2,
              nextExpiresAt: "2026-12-13T05:28:43.000Z",
            },
          },
        },
      ],
    });
  }).pipe(
    Effect.provide([
      ServerSettings.layerTest({ usageLimitSources: {} }),
      Layer.mock(BackgroundPolicy.BackgroundPolicy)({
        shouldRunScopeWork: () => Effect.succeed(false),
      }),
      Layer.succeed(SecretResolver.SecretResolver, {
        label: (provider) => Effect.succeed(provider),
        read: (references) => Effect.succeed(references.map(() => undefined)),
        invalidate: () => Effect.void,
      }),
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("Unexpected network request")),
      ),
      NodeCrypto.layer,
      CmaUsageSource.layer.pipe(Layer.provide(readerLayer(Effect.succeed([account])))),
    ]),
  ),
);

it.effect("redeems a CMA reset credit through UsageLimitSources and immediately refreshes", () => {
  let remainingCredits = 2;
  const redeemedAccounts: string[] = [];
  const restoredDrivers: string[] = [];
  return Effect.gen(function* () {
    const sources = yield* UsageLimitSources.make;
    yield* sources.refresh;
    const before = (yield* sources.current).find((source) => source.kind === "cma");
    expect(before?.accounts[0]?.usageLimits.resetCredits?.availableCount).toBe(2);

    const result = yield* sources.consumeResetCredit({
      sourceId: UsageLimitSourceId.make("cma"),
      accountId: "account-a",
      creditId: CmaUsageReader.CMA_NEXT_RESET_CREDIT_ID,
    });
    expect(result).toEqual({ outcome: "reset" });
    expect(redeemedAccounts).toEqual(["account-a"]);
    expect(restoredDrivers).toEqual(["codex"]);

    const after = (yield* sources.current).find((source) => source.kind === "cma");
    expect(after?.accounts[0]?.usageLimits.resetCredits?.availableCount).toBe(1);
  }).pipe(
    Effect.provide([
      ServerSettings.layerTest({ usageLimitSources: {} }),
      Layer.mock(BackgroundPolicy.BackgroundPolicy)({
        shouldRunScopeWork: () => Effect.succeed(false),
      }),
      Layer.succeed(SecretResolver.SecretResolver, {
        label: (provider) => Effect.succeed(provider),
        read: (references) => Effect.succeed(references.map(() => undefined)),
        invalidate: () => Effect.void,
      }),
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("Unexpected network request")),
      ),
      NodeCrypto.layer,
      CmaUsageSource.layer.pipe(
        Layer.provide(
          Layer.mock(AccountPoolService)({
            notifyQuotaRestored: (driverKind) =>
              Effect.sync(() => {
                restoredDrivers.push(driverKind);
              }),
          }),
        ),
        Layer.provide(
          readerLayer(
            Effect.sync(() => [
              {
                ...account,
                resetCredits: {
                  availableCount: remainingCredits,
                  nextExpiresAt: "2026-12-13T05:28:43.000Z",
                  nextCreditId: CmaUsageReader.CMA_NEXT_RESET_CREDIT_ID,
                },
              },
            ]),
            (accountId) =>
              Effect.sync(() => {
                redeemedAccounts.push(accountId);
                remainingCredits -= 1;
                return { outcome: "reset" as const };
              }),
          ),
        ),
      ),
    ]),
  );
});

it.effect("derives CMA window kind from window duration rather than slot name", () =>
  Effect.gen(function* () {
    const extension = yield* UsageLimitSources.UsageLimitSourceExtension;
    const [snapshot] = yield* extension.read([]);
    expect(snapshot?.accounts[0]?.usageLimits.windows).toEqual([
      {
        id: "primary",
        kind: "weekly",
        label: "7-day",
        usedPercent: 100,
        windowDurationMins: 10_080,
      },
    ]);
  }).pipe(
    Effect.provide(
      CmaUsageSource.layer.pipe(
        Layer.provide(
          readerLayer(
            Effect.succeed([
              {
                ...account,
                quota: {
                  checkedAt: "2026-11-21T00:00:00.000Z",
                  windows: [
                    {
                      id: "primary" as const,
                      label: "7-day",
                      usedPercent: 100,
                      windowMinutes: 10_080,
                    },
                  ],
                },
              },
            ]),
          ),
        ),
      ),
    ),
  ),
);
