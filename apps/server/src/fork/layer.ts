import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ServerConfig } from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as AccountPool from "./accountPool/AccountPoolService.ts";
import * as UsageLimitFailover from "./accountPool/usageLimitFailoverHook.ts";
import * as CmaUsageReader from "./cma/cmaUsageReader.ts";
import * as CmaUsageSource from "./cma/cmaUsageSource.ts";

const reader = CmaUsageReader.layer.pipe(Layer.provide(ProcessRunner.layer));
const accountPool = Layer.unwrap(
  Effect.map(ServerConfig, ({ stateDir }) => AccountPool.layer(stateDir)),
).pipe(Layer.provide(reader), Layer.provide(ProcessRunner.layer));

export const layer = Layer.unwrap(
  Effect.map(ServerConfig, ({ stateDir }) => CmaUsageSource.layerWithCache(stateDir)),
).pipe(Layer.provideMerge(accountPool), Layer.provide(reader));

export const layerUsageLimitFailover = UsageLimitFailover.layer;
