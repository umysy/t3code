import * as CmaPool from "./accountPool/cmaPoolAdapter.ts";
import { probeEnabled } from "./cma/cmaRuntime.ts";
import { CmaMode, makeMode } from "./cma/cmaMode.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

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
    if (mode.enabled()) {
      const probe = yield* probeEnabled(
        yield* CmaUsageReader.CmaUsageReader,
        yield* CmaPool.CmaPoolAdapter,
      ).pipe(Effect.timeout("15 seconds"), Effect.result);
      if (probe._tag === "Failure")
        yield* mode.rejectStartup(
          typeof probe.failure === "string" ? probe.failure : "unavailable",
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
