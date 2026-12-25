import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";
import { EnvironmentAuthorizationError } from "../auth.ts";
import { TrimmedNonEmptyString } from "../baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "../providerInstance.ts";

export const ACCOUNT_POOL_WS_METHODS = {
  forkAccountPoolSubscribe: "fork.accountPool.subscribe",
  forkAccountPoolGetState: "fork.accountPool.getState",
  forkAccountPoolPin: "fork.accountPool.pin",
  forkAccountPoolUnpin: "fork.accountPool.unpin",
  forkAccountPoolSetExcluded: "fork.accountPool.setExcluded",
  forkAccountPoolSetCmaRotation: "fork.accountPool.setCmaRotation",
  forkAccountPoolSetCmaMode: "fork.accountPool.setCmaMode",
} as const;

const AccountKey = Schema.Union([
  Schema.TemplateLiteral(["cma:", Schema.String]).check(Schema.isMinLength(5)),
  Schema.TemplateLiteral(["instance:", Schema.String]).check(Schema.isMinLength(10)),
]);
const DriverInput = Schema.Struct({ driverKind: ProviderDriverKind });
const AccountInput = Schema.Struct({ ...DriverInput.fields, accountKey: AccountKey });
const UnpinInput = Schema.Struct({
  ...DriverInput.fields,
  expectedAccountKey: Schema.optionalKey(AccountKey),
});
const SetExcludedInput = Schema.Struct({ ...AccountInput.fields, excluded: Schema.Boolean });
const SetCmaRotationInput = Schema.Struct({ enabled: Schema.Boolean });

const Entry = {
  enabled: Schema.optionalKey(Schema.Boolean),
  excluded: Schema.optionalKey(Schema.Boolean),
  rateLimited: Schema.optionalKey(Schema.Boolean),
  current: Schema.optionalKey(Schema.Boolean),
  windows: Schema.Array(
    Schema.Struct({ usedPercent: Schema.Number, resetsAt: Schema.optionalKey(Schema.Number) }),
  ),
};
const CmaModeInput = Schema.Struct({
  action: Schema.Literals(["preview", "apply", "interrupt", "cancel"]),
  revision: Schema.String,
});
export type CmaModeInput = typeof CmaModeInput.Type;
const CmaState = Schema.Struct({
  desired: Schema.Boolean,
  enabled: Schema.Boolean,
  revision: Schema.String,
  phase: Schema.Literals(["idle", "checking", "confirm", "waiting", "switching", "failed"]),
  account: Schema.optionalKey(Schema.String),
  rotation: Schema.optionalKey(Schema.Boolean),
  error: Schema.optionalKey(
    Schema.Literals(["login", "route", "unavailable", "conflict", "failed"]),
  ),
});
export type CmaState = typeof CmaState.Type;
const AccountPoolState = Schema.Struct({
  cma: Schema.optionalKey(CmaState),
  pinnedAccountKey: Schema.optionalKey(Schema.String),
  excludedAccountKeys: Schema.Array(Schema.String),
  cmaRotationEnabled: Schema.NullOr(Schema.Boolean),
  accounts: Schema.Array(
    Schema.Union([
      Schema.Struct({ ...Entry, kind: Schema.Literal("cma"), key: AccountKey }),
      Schema.Struct({
        ...Entry,
        kind: Schema.Literal("instance"),
        key: AccountKey,
        instanceId: ProviderInstanceId,
        modelSlugs: Schema.Array(Schema.String),
      }),
    ]),
  ),
});
export type AccountPoolState = typeof AccountPoolState.Type;

export class AccountPoolRpcError extends Schema.TaggedError<
  AccountPoolRpcError,
  { readonly brand: unique symbol }
>()("AccountPoolRpcError", { detail: TrimmedNonEmptyString }) {
  override get message() {
    return this.detail;
  }
}

const error = Schema.Union([AccountPoolRpcError, EnvironmentAuthorizationError]);

export const accountPoolRpcs = [
  Rpc.make(ACCOUNT_POOL_WS_METHODS.forkAccountPoolSubscribe, {
    payload: Schema.Struct({}),
    success: Schema.Null,
    error,
    stream: true,
  }),
  Rpc.make(ACCOUNT_POOL_WS_METHODS.forkAccountPoolGetState, {
    payload: DriverInput,
    success: AccountPoolState,
    error,
  }),
  Rpc.make(ACCOUNT_POOL_WS_METHODS.forkAccountPoolPin, { payload: AccountInput, error }),
  Rpc.make(ACCOUNT_POOL_WS_METHODS.forkAccountPoolUnpin, { payload: UnpinInput, error }),
  Rpc.make(ACCOUNT_POOL_WS_METHODS.forkAccountPoolSetExcluded, {
    payload: SetExcludedInput,
    error,
  }),
  Rpc.make(ACCOUNT_POOL_WS_METHODS.forkAccountPoolSetCmaMode, {
    payload: CmaModeInput,
    success: Schema.Void,
    error,
  }),
  Rpc.make(ACCOUNT_POOL_WS_METHODS.forkAccountPoolSetCmaRotation, {
    payload: SetCmaRotationInput,
    error,
  }),
] as const;
