import * as CmaPool from "./accountPool/cmaPoolAdapter.ts";
import { probeCma } from "./cma/cmaRuntime.ts";
import { CmaMode, makeMode } from "./cma/cmaMode.ts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { ServerConfig } from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as AccountPool from "./accountPool/AccountPoolService.ts";
import * as UsageLimitFailover from "./accountPool/usageLimitFailoverHook.ts";
import * as CmaUsageReader from "./cma/cmaUsageReader.ts";
import * as CmaUsageSource from "./cma/cmaUsageSource.ts";

const reader = CmaUsageReader.layer.pipe(Layer.provide(ProcessRunner.layer));
export const layerMode = Layer.effect(
  CmaMode,
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig;
    const mode = yield* makeMode(stateDir);
    // oxlint-disable-next-line effecttsgo/process-env-in-effect -- temporary test branch only
    if (mode.enabled() && process.env.T3_TEST_FAKE_CMA !== "1") {
      const reader = yield* CmaUsageReader.CmaUsageReader;
      const adapter = yield* CmaPool.CmaPoolAdapter;
      const checked = yield* Deferred.make<void>();
      mode.startupCheck = Deferred.await(checked);
      yield* SubscriptionRef.update(mode.state, (state) => ({
        ...state,
        phase: "checking" as const,
      }));
      // The CLIs take several seconds, so only new default Codex sessions wait for them.
      yield* probeCma(reader, adapter, "apply").pipe(
        Effect.timeout(ProcessRunner.DEFAULT_TIMEOUT),
        Effect.matchEffect({
          onFailure: (error) =>
            mode.rejectStartup(typeof error === "string" ? error : "unavailable"),
          onSuccess: () =>
            SubscriptionRef.update(mode.state, (state) => ({ ...state, phase: "idle" as const })),
        }),
        Effect.ensuring(Deferred.succeed(checked, undefined)),
        Effect.forkScoped,
      );
    }
    return mode;
  }),
).pipe(
  Layer.provide(Layer.fresh(CmaPool.layer)),
  Layer.provide(reader),
  Layer.provide(ProcessRunner.layer),
);
const accountPool = Layer.unwrap(
  Effect.map(ServerConfig, ({ stateDir }) => AccountPool.layer(stateDir)),
).pipe(Layer.provide(reader), Layer.provide(ProcessRunner.layer));

export const layer = Layer.unwrap(
  Effect.map(ServerConfig, ({ stateDir }) => CmaUsageSource.layerWithCache(stateDir)),
).pipe(Layer.provideMerge(accountPool), Layer.provideMerge(reader));

export const layerUsageLimitFailover = UsageLimitFailover.layer;
