import { AccountPoolRpcError, type CmaModeInput } from "@t3tools/contracts";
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

const checkRoute = Effect.fn("CmaRuntime.checkRoute")(
  function* (binaryPath: string, rotation: boolean) {
    const { client } = yield* withCodexAppServerClient({
      binaryPath,
      environment: yield* HostProcess.Environment,
      cwd: process.cwd(),
    });
    const account = yield* client.request("account/read", {});
    const { config } = yield* client.request("config/read", { includeLayers: false });
    if (account.account?.type !== "chatgpt" || !account.account.email)
      return yield* Effect.fail("login" as const);
    const endpoint = codexCustomEndpoint(config);
    if (
      rotation
        ? !endpoint || !["127.0.0.1", "localhost", "[::1]"].includes(new URL(endpoint).hostname)
        : !codexRoutesSpendNativeQuota(account, config)
    )
      return yield* Effect.fail("route" as const);
    return account.account.email.trim().toLowerCase();
  },
  Effect.scoped,
  Effect.mapError((error) =>
    error === "login" || error === "route" ? error : ("unavailable" as const),
  ),
);

export const probeEnabled = Effect.fn("CmaRuntime.probeEnabled")(function* (
  reader: CmaUsageReader["Service"],
  adapter: CmaPoolAdapter["Service"],
) {
  if (!adapter.previewRotation) return yield* Effect.fail("unavailable" as const);
  const { enabled: rotation } = yield* adapter
    .previewRotation()
    .pipe(Effect.mapError(() => "unavailable" as const));
  const accounts = yield* reader.read.pipe(Effect.mapError(() => "unavailable" as const));
  const selected = accounts.find((a) => a.current && a.enabled && !a.error);
  if (!selected?.email) return yield* Effect.fail("login" as const);
  const email = yield* checkRoute(wrapper, rotation);
  if (selected.email.trim().toLowerCase() !== email) return yield* Effect.fail("conflict" as const);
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
  const context = yield* Effect.context<Effect.Services<ReturnType<typeof checkRoute>>>();
  if (!mode || !gate || !reader || !adapter?.previewRotation || !sessions.codexBusy || !hook)
    return (_input: CmaModeInput) =>
      Effect.fail(new AccountPoolRpcError({ detail: "CMA integration is unavailable." }));

  const probe = Effect.fn("CmaRuntime.probe")(function* (enabled: boolean) {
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
    if (!enabled) return { email: yield* checkRoute("codex", false), rotation: false };
    return yield* probeEnabled(reader, adapter);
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
