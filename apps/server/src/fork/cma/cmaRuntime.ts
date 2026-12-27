import { AccountPoolRpcError, type CmaModeInput } from "@t3tools/contracts/fork/accountPool";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { ProviderSessionManagerV2Shape } from "../../orchestration-v2/ProviderSessionManager.ts";
import { ProviderInstallationGate } from "../../provider/ProviderInstallationGate.ts";
import {
  codexRoutesSpendNativeQuota,
  codexCustomEndpoint,
  withCodexAppServerClient,
} from "../../provider/CodexProvider.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import type { UsageLimitSources } from "../../usage/UsageLimitSources.ts";
import { CmaPoolAdapter } from "../accountPool/cmaPoolAdapter.ts";
import type { UsageLimitFailoverHook } from "../accountPool/usageLimitFailoverHook.ts";
import { controller } from "./cmaController.ts";
import { type CmaMode, defaultCodex, wrapper } from "./cmaMode.ts";
import { CmaUsageReader } from "./cmaUsageReader.ts";

/** Before the user confirms, checks must leave the native Codex login alone. */
type ProbeStage = "preview" | "apply";

// Every wrapper launch otherwise replaces the login in Codex's home with CMA's current account.
const KEEP_NATIVE_LOGIN = {
  CODEX_MULTI_AUTH_AUTO_SYNC_ON_STARTUP: "0",
  CODEX_MULTI_AUTH_FORCE_FILE_AUTH_STORE: "0",
};

const readRoute = Effect.fn("CmaRuntime.readRoute")(
  function* (binaryPath: string, stage: ProbeStage) {
    const environment = yield* HostProcess.Environment;
    const { client } = yield* withCodexAppServerClient({
      binaryPath,
      environment: stage === "preview" ? { ...environment, ...KEEP_NATIVE_LOGIN } : environment,
      cwd: process.cwd(),
    });
    const account = yield* client.request("account/read", {});
    const { config } = yield* client.request("config/read", { includeLayers: false });
    return { account, config };
  },
  Effect.scoped,
  Effect.mapError(() => "unavailable" as const),
);

const loginEmail = Effect.fn("CmaRuntime.loginEmail")(function* ({
  account: { account },
}: Effect.Success<ReturnType<typeof readRoute>>) {
  if (account?.type !== "chatgpt" || !account.email) return yield* Effect.fail("login" as const);
  return account.email.trim().toLowerCase();
});

const probeNative = Effect.fn("CmaRuntime.probeNative")(function* (stage: ProbeStage) {
  const route = yield* readRoute("codex", stage);
  const email = yield* loginEmail(route);
  if (!codexRoutesSpendNativeQuota(route.account, route.config))
    return yield* Effect.fail("route" as const);
  return { email, rotation: false };
});

export const probeCma = Effect.fn("CmaRuntime.probeCma")(function* (
  reader: CmaUsageReader["Service"],
  adapter: CmaPoolAdapter["Service"],
  stage: ProbeStage,
) {
  if (!adapter.previewRotation) return yield* Effect.fail("unavailable" as const);
  const [{ enabled: rotation }, accounts] = yield* Effect.all(
    [adapter.previewRotation(), reader.readSaved],
    { concurrency: "unbounded" },
  ).pipe(Effect.mapError(() => "unavailable" as const));
  const selected = accounts.find((a) => a.current && a.enabled && !a.error);
  if (!selected?.email) return yield* Effect.fail("login" as const);
  const email = selected.email.trim().toLowerCase();
  const route = yield* readRoute(wrapper, stage);
  const endpoint = codexCustomEndpoint(route.config);
  const local =
    endpoint !== undefined &&
    ["127.0.0.1", "localhost", "[::1]"].includes(new URL(endpoint).hostname);
  if (rotation ? !local : endpoint !== undefined) return yield* Effect.fail("route" as const);
  if (stage === "apply" && (yield* loginEmail(route)) !== email)
    return yield* Effect.fail("conflict" as const);
  return { email, rotation };
});

export const makeCmaCommand = Effect.fn("CmaRuntime.makeCommand")(function* (
  mode: CmaMode["Service"] | undefined,
  sessions: ProviderSessionManagerV2Shape,
  sources: UsageLimitSources["Service"],
  hook: UsageLimitFailoverHook["Service"] | undefined,
) {
  const reader = Option.getOrUndefined(yield* Effect.serviceOption(CmaUsageReader));
  const adapter = Option.getOrUndefined(yield* Effect.serviceOption(CmaPoolAdapter));
  const gate = Option.getOrUndefined(yield* Effect.serviceOption(ProviderInstallationGate));
  const settings = yield* ServerSettingsService;
  const context = yield* Effect.context<Effect.Services<ReturnType<typeof readRoute>>>();
  if (!mode || !gate || !reader || !adapter?.previewRotation || !sessions.codexBusy || !hook)
    return (_input: CmaModeInput) =>
      Effect.fail(new AccountPoolRpcError({ detail: "CMA integration is unavailable." }));

  const probe = Effect.fn("CmaRuntime.probe")(function* (enabled: boolean, stage: ProbeStage) {
    const server = yield* settings.getSettings.pipe(Effect.mapError(() => "failed" as const));
    const instance = server.providerInstances[defaultCodex];
    const config = instance?.config as Record<string, unknown> | undefined;
    if (
      instance?.enabled === false ||
      instance?.usageAccess === "denied" ||
      instance?.environment?.length ||
      config?.setupMode === "managed" ||
      config?.homePath ||
      config?.launchArgs ||
      (config?.binaryPath && config.binaryPath !== "codex")
    )
      return yield* Effect.fail("route" as const);
    return yield* enabled ? probeCma(reader, adapter, stage) : probeNative(stage);
  }, Effect.provide(context));
  return controller(mode, {
    probe,
    gate,
    busy: sessions.codexBusy,
    close: sessions.closeInstance(defaultCodex).pipe(Effect.mapError(() => "failed" as const)),
    clear: Effect.gen(function* () {
      yield* hook.pool.resetCmaCycle ?? Effect.void;
      yield* sources.withdrawCma ?? Effect.void;
    }),
    refresh: sources.refreshFresh,
  });
});
