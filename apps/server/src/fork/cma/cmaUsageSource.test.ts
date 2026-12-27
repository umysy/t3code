import * as NodeServices from "@effect/platform-node/NodeServices";
import * as TestClock from "effect/testing/TestClock";
import * as FileSystem from "effect/FileSystem";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";

import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as UsageLimitSources from "../../usage/UsageLimitSources.ts";
import * as CmaUsageReader from "./cmaUsageReader.ts";
import { AccountPoolService } from "../accountPool/AccountPoolService.ts";
import * as CmaUsageSource from "./cmaUsageSource.ts";
import { CmaMode, makeMode } from "./cmaMode.ts";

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
) =>
  Layer.mock(CmaUsageReader.CmaUsageReader)({ read, readProgress: () => read, redeemResetCredit });

it.effect("restores only display data across launches until the current login is verified", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(account.quota.checkedAt));
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-usage-" });
    const layer = CmaUsageSource.layerWithCache(dir).pipe(
      Layer.provide(readerLayer(Effect.succeed([account]))),
    );
    const load = Effect.gen(function* () {
      const extension = yield* UsageLimitSources.UsageLimitSourceExtension;
      return extension.initial;
    });
    yield* Effect.gen(function* () {
      const extension = yield* UsageLimitSources.UsageLimitSourceExtension;
      yield* extension.read([]);
    }).pipe(Effect.provide(layer));
    const snapshot = yield* load.pipe(Effect.provide(layer));
    expect(snapshot?.accounts[0]).toMatchObject({
      enabled: false,
      usageLimits: {
        checkedAt: account.quota.checkedAt,
        windows: [{ usedPercent: 12 }],
        unavailable: { reason: "probeFailed" },
      },
    });
    expect(snapshot?.accounts[0]?.usageLimits.resetCredits).toBeUndefined();
    yield* TestClock.adjust("24 hours");
    expect((yield* load.pipe(Effect.provide(layer)))?.accounts).toEqual([]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "disabling withdraws cached accounts and stops refresh and redemption until re-enabled",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mode-" });
      const mode = yield* makeMode(dir);
      let reads = 0;
      const source = CmaUsageSource.layerWithCache(dir).pipe(
        Layer.provide(Layer.succeed(CmaMode, mode)),
        Layer.provide(
          readerLayer(
            Effect.sync(() => {
              reads++;
              return [account];
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const ext = yield* UsageLimitSources.UsageLimitSourceExtension;
        expect(yield* ext.read([], true)).toEqual([]);
        expect(reads).toBe(0);
        yield* TestClock.withLive(mode.commit(true));
        const previous = yield* ext.read([], true);
        expect(reads).toBe(1);
        yield* TestClock.withLive(mode.commit(false));
        expect(yield* ext.read(previous, true)).toEqual([]);
        expect(
          yield* ext.consumeResetCredit!({
            sourceId: UsageLimitSourceId.make("cma"),
            accountId: "account-a",
            creditId: CmaUsageReader.CMA_NEXT_RESET_CREDIT_ID,
          }),
        ).toMatchObject({ _tag: "None" });
        expect(reads).toBe(1);
        expect((yield* makeMode(dir)).enabled()).toBe(false);
        yield* TestClock.withLive(mode.commit(true));
        expect(yield* TestClock.withLive(ext.read([], true))).toHaveLength(1);
        expect(reads).toBe(2);
      }).pipe(Effect.provide(source));
    }).pipe(Effect.provide(NodeServices.layer)),
);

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

it.effect("keeps the cached CMA snapshot when a live refresh is throttled", () =>
  Effect.gen(function* () {
    const extension = yield* UsageLimitSources.UsageLimitSourceExtension;
    const previous = {
      id: UsageLimitSourceId.make("cma"),
      kind: "cma" as const,
      label: "CMA",
      checkedAt: "2026-11-21T00:00:00.000Z",
      accounts: [
        {
          id: "account-a",
          driver: ProviderDriverKind.make("codex"),
          usageLimits: {
            checkedAt: account.quota.checkedAt,
            windows: [],
            unavailable: { reason: "probeFailed" as const, message: "Previous failure" },
          },
        },
      ],
      error: "Previous failure",
    };
    const [snapshot] = yield* extension.read([previous], true, undefined, true);
    expect(snapshot).toBe(previous);
  }).pipe(
    Effect.provide(
      CmaUsageSource.layer.pipe(
        Layer.provide(
          readerLayer(
            Effect.fail(
              new CmaUsageReader.CmaProbeFailure({ command: "forecast", kind: "throttled" }),
            ),
          ),
        ),
      ),
    ),
  ),
);

it.effect("preserves newer CMA windows while applying current availability and credits", () => {
  let reads = 0;
  return Effect.gen(function* () {
    const sources = yield* UsageLimitSources.make;
    yield* sources.refresh;
    yield* sources.refreshFresh;
    expect((yield* sources.current)[0]?.accounts[0]?.usageLimits.checkedAt).toBe(
      account.quota.checkedAt,
    );
    yield* sources.refreshFresh;
    const snapshot = (yield* sources.current).find((source) => source.kind === "cma");
    expect(snapshot).toMatchObject({
      id: "cma",
      accounts: [
        {
          id: "account-a",
          driver: ProviderDriverKind.make("codex"),
          usageLimits: {
            checkedAt: account.quota.checkedAt,
            windows: [{ usedPercent: 12 }],
            unavailable: { reason: "probeFailed" },
            resetCredits: {
              availableCount: 1,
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
      CmaUsageSource.layer.pipe(
        Layer.provide(
          readerLayer(
            Effect.sync(() => [
              {
                ...account,
                workspaceId: "stable",
                ...(reads++ === 0
                  ? {}
                  : reads === 2
                    ? { quota: { ...account.quota, checkedAt: "2026-11-20T00:00:00.000Z" } }
                    : {
                        error: "Cooling down",
                        resetCredits: { ...account.resetCredits, availableCount: 1 },
                        quota: { checkedAt: "2026-11-20T00:00:00.000Z", windows: [] },
                      }),
              },
            ]),
          ),
        ),
      ),
    ]),
  );
});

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
      {
        id: "secondary",
        kind: "monthly",
        label: "30-day",
        usedPercent: 40,
        windowDurationMins: 43_200,
      },
    ]);
    expect(snapshot?.accounts[1]?.usageLimits.windows).toEqual([
      { id: "primary", kind: "other", label: "Quota", usedPercent: 12 },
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
                    {
                      id: "secondary" as const,
                      label: "30-day",
                      usedPercent: 40,
                      windowMinutes: 43_200,
                    },
                  ],
                },
              },
              {
                ...account,
                id: "account-b",
                quota: {
                  checkedAt: "2026-11-21T00:00:00.000Z",
                  windows: [{ id: "primary" as const, label: "Quota", usedPercent: 12 }],
                },
              },
            ]),
          ),
        ),
      ),
    ),
  ),
);
