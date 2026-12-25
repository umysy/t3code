import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  SecretProviderId,
  ServerConfigStreamEvent,
  UsageLimitSourceId,
  type ServerProviderUsageWindow,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageLimitSources from "./UsageLimitSources.ts";
import * as AntigravityCliUsageReader from "./antigravityCliUsageReader.ts";
import * as CmaUsageReader from "./cmaUsageReader.ts";

const encodeConfigEvent = Schema.encodeSync(ServerConfigStreamEvent);

it.effect("coalesces CMA refreshes and keeps a successful snapshot for five minutes", () => {
  let reads = 0;
  return Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-21T00:00:00.000Z"));
    const sources = yield* UsageLimitSources.make;
    yield* sources.refresh();
    yield* sources.refresh();
    expect(reads).toBe(1);
    yield* TestClock.adjust("5 minutes");
    yield* sources.refresh();
    expect(reads).toBe(2);
    yield* sources.refresh({ force: true });
    expect(reads).toBe(3);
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
      Layer.succeed(CmaUsageReader.CmaUsageReader, {
        read: Effect.sync(() => {
          reads += 1;
          return [
            {
              id: "account-a",
              enabled: true,
              quota: { checkedAt: "2026-11-21T00:00:00.000Z", windows: [] },
            },
          ];
        }),
      }),
    ]),
  );
});

it.effect("throttles repeated failed CMA reads for five minutes", () => {
  let reads = 0;
  return Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-21T00:00:00.000Z"));
    const sources = yield* UsageLimitSources.make;
    yield* sources.refresh();
    yield* sources.refresh();
    expect(reads).toBe(1);
    yield* TestClock.adjust("5 minutes");
    yield* sources.refresh();
    expect(reads).toBe(2);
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
      Layer.succeed(CmaUsageReader.CmaUsageReader, {
        read: Effect.suspend(() => {
          reads += 1;
          return Effect.fail(
            new CmaUsageReader.CmaProbeFailure({
              command: "status",
              kind: "commandFailed",
            }),
          );
        }),
      }),
    ]),
  );
});

it.effect("publishes the built-in CMA snapshot with disabled accounts visible", () =>
  Effect.gen(function* () {
    const sources = yield* UsageLimitSources.make;
    yield* sources.refresh();
    const cma = (yield* sources.current).find((source) => source.kind === "cma");
    expect(cma).toMatchObject({
      id: "cma",
      kind: "cma",
      accounts: [
        {
          id: "account-a",
          driver: "codex",
          enabled: true,
          subscription: { planDisplayName: "ChatGPT Plus", expiresAt: "2027-01-02T03:04:05.000Z" },
          usageLimits: {
            windows: [
              { id: "primary", label: "7-hour", usedPercent: 12, windowDurationMins: 420 },
              { id: "secondary", label: "7-day", usedPercent: 34, windowDurationMins: 10080 },
            ],
          },
        },
        { id: "account-b", enabled: false },
        {
          id: "account-c",
          email: "c@example.test",
          enabled: true,
          current: false,
          subscription: { planDisplayName: "ChatGPT Pro", expiresAt: "2027-06-15T03:04:05.000Z" },
          usageLimits: {
            windows: [
              { id: "primary", label: "5-hour", usedPercent: 48, windowDurationMins: 300 },
              { id: "secondary", label: "7-day", usedPercent: 61, windowDurationMins: 10080 },
            ],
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
      Layer.succeed(CmaUsageReader.CmaUsageReader, {
        read: Effect.succeed<ReadonlyArray<CmaUsageReader.CmaUsageAccount>>([
          {
            id: "account-a",
            email: "a@example.test",
            enabled: true,
            plan: "ChatGPT Plus",
            subscription: {
              planDisplayName: "ChatGPT Plus",
              expiresAt: "2027-01-02T03:04:05.000Z",
            },
            quota: {
              checkedAt: "2026-11-21T00:00:00.000Z",
              windows: [
                {
                  id: "primary",
                  label: "7-hour",
                  usedPercent: 12,
                  windowMinutes: 420,
                  resetsAt: "2026-11-21T07:00:00.000Z",
                },
                {
                  id: "secondary",
                  label: "7-day",
                  usedPercent: 34,
                  windowMinutes: 10080,
                  resetsAt: "2026-11-28T00:00:00.000Z",
                },
              ],
            },
          },
          {
            id: "account-b",
            enabled: false,
            quota: { checkedAt: "2026-11-21T00:00:00.000Z", windows: [] },
          },
          {
            id: "account-c",
            email: "c@example.test",
            enabled: true,
            current: false,
            subscription: {
              planDisplayName: "ChatGPT Pro",
              expiresAt: "2027-06-15T03:04:05.000Z",
            },
            quota: {
              checkedAt: "2026-11-21T00:00:00.000Z",
              windows: [
                {
                  id: "primary",
                  label: "5-hour",
                  usedPercent: 48,
                  windowMinutes: 300,
                  resetsAt: "2026-11-21T05:00:00.000Z",
                },
                {
                  id: "secondary",
                  label: "7-day",
                  usedPercent: 61,
                  windowMinutes: 10080,
                  resetsAt: "2026-11-28T00:00:00.000Z",
                },
              ],
            },
          },
        ]),
      }),
    ]),
  ),
);

it.effect("keeps malformed source URLs encodable for config subscribers", () =>
  Effect.gen(function* () {
    const sources = yield* UsageLimitSources.make;
    yield* sources.refresh();
    const snapshots = yield* sources.current;
    expect(snapshots.map((source) => source.label)).toEqual([
      "local-hub",
      "opaque-hub",
      "Named hub",
      "hub.test:8317",
      "Usage limit source",
    ]);
    // Only an http(s) hub URL names an endpoint an agent can be sent to.
    expect(snapshots.map((source) => source.origin)).toEqual([
      undefined,
      undefined,
      undefined,
      "https://hub.test:8317",
      undefined,
    ]);
    expect(snapshots[3]?.endpoint).toBe("https://hub.test:8317/team-a");
    expect(() =>
      encodeConfigEvent({
        version: 1,
        type: "usageLimitSourcesUpdated",
        payload: { sources: snapshots },
      }),
    ).not.toThrow();
    expect(snapshots.every((source) => source.error === "No management key configured.")).toBe(
      true,
    );
  }).pipe(
    Effect.provide([
      Layer.succeed(SecretResolver.SecretResolver, {
        label: (provider) => Effect.succeed(provider),
        read: (references) => Effect.succeed(references.map(() => undefined)),
        invalidate: () => Effect.void,
      }),
      ServerSettings.layerTest({
        usageLimitSources: {
          [UsageLimitSourceId.make("local-hub")]: {
            kind: "cliproxy",
            url: "localhost:8317",
            managementKey: "",
            enabled: true,
          },
          [UsageLimitSourceId.make("opaque-hub")]: {
            kind: "cliproxy",
            url: "file:///tmp/hub",
            managementKey: "",
            enabled: true,
          },
          [UsageLimitSourceId.make("named-hub")]: {
            kind: "cliproxy",
            url: "localhost:8317",
            label: "Named hub",
            managementKey: "",
            enabled: true,
          },
          [UsageLimitSourceId.make("valid-hub")]: {
            kind: "cliproxy",
            url: "https://hub.test:8317/team-a/management.html",
            managementKey: "",
            enabled: true,
          },
          [UsageLimitSourceId.make(" ")]: {
            kind: "cliproxy",
            url: "localhost:8317",
            managementKey: "",
            enabled: true,
          },
        },
      }),
      Layer.mock(BackgroundPolicy.BackgroundPolicy)({
        shouldRunScopeWork: () => Effect.succeed(false),
      }),
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("Unexpected network request")),
      ),
      NodeCrypto.layer,
    ]),
  ),
);

it.effect("reads a management key from its secret provider", () => {
  const authorizations: Array<string | undefined> = [];
  const keySource = (reference: string) => ({
    provider: SecretProviderId.make("homelab"),
    reference,
  });
  return Effect.gen(function* () {
    const sources = yield* UsageLimitSources.make;
    const snapshots = yield* sources.streamChanges.pipe(
      Stream.filter((next) => next.length > 0),
      Stream.runHead,
      Effect.flatMap(Effect.fromOption),
    );
    expect(snapshots.map(({ id, error }) => ({ id, error }))).toEqual([
      { id: "resolved-hub", error: undefined },
      {
        id: "unresolved-hub",
        error: "Could not read the management key from its secret provider.",
      },
    ]);
    expect(authorizations).toEqual(["Bearer resolved-key"]);
  }).pipe(
    Effect.provide([
      ServerSettings.layerTest({
        usageLimitSources: {
          [UsageLimitSourceId.make("resolved-hub")]: {
            kind: "cliproxy",
            url: "https://resolved.test",
            managementKey: keySource("cliproxy#key"),
            enabled: true,
          },
          [UsageLimitSourceId.make("unresolved-hub")]: {
            kind: "cliproxy",
            url: "https://unresolved.test",
            managementKey: keySource("missing#key"),
            enabled: true,
          },
        },
      }),
      Layer.mock(BackgroundPolicy.BackgroundPolicy)({
        shouldRunScopeWork: () => Effect.succeed(false),
      }),
      Layer.succeed(SecretResolver.SecretResolver, {
        label: (provider) => Effect.succeed(provider),
        read: (references) =>
          Effect.succeed(
            references.map((reference) =>
              reference.reference === "cliproxy#key" ? "resolved-key" : undefined,
            ),
          ),
        invalidate: () => Effect.void,
      }),
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.sync(() => {
            authorizations.push(request.headers.authorization);
            return HttpClientResponse.fromWeb(request, Response.json({ files: [] }));
          }),
        ),
      ),
      NodeCrypto.layer,
    ]),
  );
});

it.effect("retains the last good CMA snapshot when a later refresh fails", () => {
  let failed = false;
  return Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-21T00:00:00.000Z"));
    const sources = yield* UsageLimitSources.make;
    yield* sources.refresh();
    const first = (yield* sources.current).find((source) => source.kind === "cma");
    expect(first?.accounts).toHaveLength(1);

    failed = true;
    yield* TestClock.adjust("5 minutes");
    yield* sources.refresh();
    const second = (yield* sources.current).find((source) => source.kind === "cma");
    expect(second?.accounts).toEqual(first?.accounts);
    expect(second?.error).toBe("codex-multi-auth status failed.");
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
      Layer.succeed(CmaUsageReader.CmaUsageReader, {
        read: Effect.suspend(() =>
          failed
            ? Effect.fail(
                new CmaUsageReader.CmaProbeFailure({ command: "status", kind: "commandFailed" }),
              )
            : Effect.succeed([
                {
                  id: "account-a",
                  email: "a@example.test",
                  enabled: true,
                  quota: {
                    checkedAt: "2026-11-21T00:00:00.000Z",
                    windows: [
                      {
                        id: "primary" as const,
                        label: "7-hour" as const,
                        usedPercent: 20,
                      },
                    ],
                  },
                },
              ]),
        ),
      }),
    ]),
  );
});

it.effect("keeps an account's last good reading when the hub's next read of it is refused", () => {
  let refused = true;
  let workspace = "account-a";
  let listsIdentity = true;
  const readAccount = Effect.gen(function* () {
    const sources = yield* UsageLimitSources.make;
    return Effect.gen(function* () {
      yield* sources.refresh();
      const [source] = yield* sources.current;
      return source?.accounts[0]?.usageLimits;
    });
  });
  return Effect.gen(function* () {
    const read = yield* readAccount;
    // Nothing to keep yet: the account stays listed as unreadable.
    expect(yield* read).toMatchObject({ windows: [], unavailable: { reason: "probeFailed" } });
    refused = false;
    const good = yield* read;
    expect(good?.windows.map((window) => window.usedPercent)).toEqual([78]);
    expect(good?.unavailable).toBeUndefined();
    refused = true;
    expect(yield* read).toEqual(good);
    // The same auth file now holds another login, whose reading is unknown.
    workspace = "account-b";
    expect(yield* read).toMatchObject({ windows: [], unavailable: { reason: "probeFailed" } });
    // A file that lists no login cannot show whether the next one is the same.
    listsIdentity = false;
    refused = false;
    yield* read;
    refused = true;
    expect(yield* read).toMatchObject({ windows: [], unavailable: { reason: "probeFailed" } });
  }).pipe(
    Effect.provide([
      ServerSettings.layerTest({
        usageLimitSources: {
          [UsageLimitSourceId.make("hub")]: {
            kind: "cliproxy",
            url: "http://hub.test:8317",
            managementKey: "management-secret",
            enabled: true,
          },
        },
      }),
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
        HttpClient.make((request) =>
          Effect.sync(() => {
            if (new URL(request.url).pathname.endsWith("/auth-files")) {
              return HttpClientResponse.fromWeb(
                request,
                Response.json({
                  files: [
                    {
                      id: "first.json",
                      auth_index: "a",
                      provider: "codex",
                      ...(listsIdentity
                        ? {
                            email: "first@example.com",
                            id_token: { chatgpt_account_id: workspace },
                          }
                        : {}),
                    },
                  ],
                }),
              );
            }
            const usage = {
              plan_type: "pro",
              rate_limit: {
                secondary_window: {
                  used_percent: 78,
                  reset_at: 4070908800,
                  limit_window_seconds: 604800,
                },
              },
            };
            return HttpClientResponse.fromWeb(
              request,
              Response.json(
                refused
                  ? { status_code: 429, body: "{}" }
                  : { status_code: 200, body: JSON.stringify(usage) },
              ),
            );
          }),
        ),
      ),
      NodeCrypto.layer,
    ]),
  );
});

const NOW = Date.parse("2026-11-13T12:00:00.000Z");
const at = (hours: number) => DateTime.formatIso(DateTime.makeUnsafe(NOW + hours * 3_600_000));
const spent = (id: string, hours: number): ServerProviderUsageWindow => ({
  id,
  kind: "weekly",
  label: id,
  usedPercent: 100,
  resetsAt: at(hours),
});
const hub = (
  accounts: ReadonlyArray<{
    driver?: string;
    models?: ReadonlyArray<string>;
    windows?: ReadonlyArray<ServerProviderUsageWindow>;
    unavailable?: true;
  }>,
): UsageLimitSourceSnapshot => ({
  id: UsageLimitSourceId.make("hub"),
  kind: "cliproxy",
  label: "hub",
  checkedAt: at(0),
  accounts: accounts.map((account, index) => ({
    id: `account-${index}`,
    driver: ProviderDriverKind.make(account.driver ?? "claudeAgent"),
    ...(account.models ? { models: account.models } : {}),
    usageLimits: {
      checkedAt: at(0),
      windows: account.windows ?? [],
      ...(account.unavailable ? { unavailable: { reason: "probeFailed" as const } } : {}),
    },
  })),
});

it.each([
  {
    name: "earliest refill when every account is spent, each at its latest spent window",
    accounts: [
      { windows: [spent("five_hour", 1), spent("seven_day", 3)] },
      { windows: [spent("five_hour", 2)] },
      { driver: "codex", windows: [] },
    ],
    model: "claude-haiku-5-5",
    expected: at(2),
  },
  {
    name: "unknown while an account still has room",
    accounts: [{ windows: [spent("five_hour", 1)] }, { windows: [] }],
    model: "claude-haiku-5-5",
    expected: null,
  },
  {
    name: "unknown while an account could not be read",
    accounts: [{ windows: [spent("five_hour", 1)] }, { unavailable: true as const }],
    model: "claude-haiku-5-5",
    expected: null,
  },
  {
    name: "unknown when a spent window has no reset or already reset",
    accounts: [{ windows: [{ ...spent("five_hour", 1), resetsAt: undefined }] }],
    model: "claude-haiku-5-5",
    expected: null,
  },
  {
    name: "a model-scoped weekly window blocks only its own model",
    accounts: [{ windows: [spent("seven_day_fable", 5)] }],
    model: "claude-haiku-5-5",
    expected: null,
  },
  {
    name: "a model-scoped weekly window blocks its own model",
    accounts: [{ windows: [spent("seven_day_fable", 5)] }],
    model: "claude-fable-5-2",
    expected: at(5),
  },
  {
    name: "no account of the driver",
    accounts: [{ driver: "codex", windows: [spent("five_hour", 1)] }],
    model: "claude-haiku-5-5",
    expected: null,
  },
  // regression: #30778 only the accounts the hub routes the model to can refill it
  {
    name: "an account of another driver the hub routes the model to counts",
    accounts: [
      { driver: "codex", models: ["gpt-5.6-sol"], windows: [spent("five_hour", 3)] },
      { models: ["claude-sonnet-4-6"], windows: [] },
    ],
    model: "gpt-5.6-sol",
    expected: at(3),
  },
  {
    name: "an account that lists no models is left out of an alias",
    accounts: [{ windows: [spent("five_hour", 1)] }, { models: [], windows: [] }],
    model: "opus",
    expected: at(1),
  },
  {
    name: "a spent Gemini quota does not hold back Claude on Antigravity",
    accounts: [
      {
        driver: "antigravity",
        models: ["claude-opus-4-6-thinking"],
        windows: [spent("3p-5h", 1), spent("gemini-5h", 24)],
      },
    ],
    model: "claude-opus-4-6-thinking",
    expected: at(1),
  },
  {
    name: "a hub thinking suffix routes by its base model",
    accounts: [
      { driver: "codex", models: ["gpt-5.2"], windows: [spent("five_hour", 3)] },
      { models: ["claude-sonnet-4-6"], windows: [] },
    ],
    model: "gpt-5.2(high)",
    expected: at(3),
  },
  {
    name: "a prefixed Gemini model is held back by the Gemini quota",
    accounts: [
      {
        driver: "antigravity",
        models: ["ag/gemini-3.1-pro-high"],
        windows: [spent("3p-5h", 1), spent("gemini-5h", 24)],
      },
    ],
    model: "ag/gemini-3.1-pro-high",
    expected: at(24),
  },
  {
    name: "an alias of unknown family is held back by every Antigravity quota",
    accounts: [{ driver: "antigravity", models: ["fast"], windows: [spent("gemini-5h", 24)] }],
    model: "fast",
    expected: at(24),
  },
  {
    name: "an own-driver account whose model list was unread still counts",
    accounts: [
      { windows: [spent("five_hour", 1)] },
      {
        driver: "antigravity",
        models: ["claude-sonnet-4-6"],
        windows: [spent("3p-5h", 8)],
      },
    ],
    model: "claude-sonnet-4-6",
    expected: at(1),
  },
  {
    name: "an Argon model waits only for the Argon quota",
    accounts: [
      {
        driver: "antigravity",
        models: ["gemini-4-argon-high"],
        windows: [spent("gemini-argon-5h", 2), spent("gemini-carbon-weekly", 96)],
      },
    ],
    model: "gemini-4-argon-high",
    expected: at(2),
  },
])("hub pool reset: $name", ({ accounts, model, expected }) => {
  expect(
    UsageLimitSources.hubPoolResetAt(
      [hub(accounts)],
      ProviderDriverKind.make("claudeAgent"),
      model,
      NOW,
    ),
  ).toBe(expected);
});

it.effect("the reset fallback refreshes its hub, and a stalled hub cannot hold the failure", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const roomLeft = { ...hub([{ windows: [spent("five_hour", 2)] }]), origin: "http://hub.test" };
    const cached = {
      ...roomLeft,
      accounts: roomLeft.accounts.map((account) => ({
        ...account,
        usageLimits: {
          ...account.usageLimits,
          windows: account.usageLimits.windows.map((window) => ({ ...window, usedPercent: 99 })),
        },
      })),
    };
    let current: ReadonlyArray<UsageLimitSourceSnapshot> = [cached];
    let refresh: Effect.Effect<void> = Effect.sync(() => {
      current = [roomLeft];
    });
    const lookup = UsageLimitSources.UsageLimitResetFallback.pipe(
      Effect.flatMap((fallback) =>
        fallback.resetAt(ProviderDriverKind.make("claudeAgent"), "http://hub.test", null),
      ),
      Effect.provide(
        UsageLimitSources.layerResetFallback.pipe(
          Layer.provide(
            Layer.mock(UsageLimitSources.UsageLimitSources)({
              current: Effect.sync(() => current),
              refresh: () => Effect.suspend(() => refresh),
            }),
          ),
        ),
      ),
    );
    // The last poll saw room; the account was spent after it.
    expect(yield* lookup).toBe(at(2));
    current = [cached];
    refresh = Effect.never;
    const stalled = yield* Effect.forkChild(lookup);
    yield* TestClock.adjust("5 seconds");
    expect(yield* Fiber.join(stalled)).toBeNull();
  }),
);

it.effect(
  "publishes, caches, and retains terminal agy CLI usage, omitting when not installed",
  () => {
    let reads = 0;
    let mode: "ok" | "fail" | "notInstalled" = "ok";
    return Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-01T12:00:00.000Z"));
      const sources = yield* UsageLimitSources.make;
      yield* sources.refresh();
      expect(reads).toBe(1);
      const first = (yield* sources.current).find((source) => source.kind === "antigravityCli");
      expect(first).toMatchObject({
        id: "antigravity-cli",
        kind: "antigravityCli",
        label: "Antigravity CLI",
        accounts: [
          {
            id: "Terminal agy",
            driver: "antigravity",
            enabled: true,
            usageLimits: {
              windows: [{ id: "gemini-5h", usedPercent: 25 }],
            },
          },
        ],
      });

      // Non-forced refresh within 5 minutes reuses the cached reading.
      yield* sources.refresh();
      expect(reads).toBe(1);

      // Forced refresh re-probes and retains cached bars with error on failure.
      mode = "fail";
      yield* sources.refresh({ force: true });
      expect(reads).toBe(2);
      const failed = (yield* sources.current).find((source) => source.kind === "antigravityCli");
      expect(failed?.accounts).toHaveLength(1);
      expect(failed?.error).toBe("agy /usage failed.");

      // notInstalled omits the source cleanly.
      mode = "notInstalled";
      yield* sources.refresh({ force: true });
      expect(reads).toBe(3);
      expect(
        (yield* sources.current).find((source) => source.kind === "antigravityCli"),
      ).toBeUndefined();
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
        Layer.succeed(AntigravityCliUsageReader.AntigravityCliUsageReader, {
          read: Effect.suspend(() => {
            reads += 1;
            if (mode === "notInstalled") {
              return Effect.fail(
                new AntigravityCliUsageReader.AntigravityCliProbeFailure({ kind: "notInstalled" }),
              );
            }
            if (mode === "fail") {
              return Effect.fail(
                new AntigravityCliUsageReader.AntigravityCliProbeFailure({ kind: "commandFailed" }),
              );
            }
            return Effect.succeed({
              checkedAt: "2026-12-01T12:00:00.000Z",
              windows: [
                {
                  id: "gemini-5h",
                  kind: "session" as const,
                  label: "Gemini · 5-hour",
                  usedPercent: 25,
                  windowDurationMins: 300,
                },
              ],
            });
          }),
        }),
      ]),
    );
  },
);
