import * as Schema from "effect/Schema";

/** What stands between a paired device and using this environment. */
export const VerificationCodeLock = Schema.Union([
  Schema.Struct({ state: Schema.Literal("locked") }),
  /** Too many wrong codes in a short time. */
  Schema.Struct({ state: Schema.Literal("paused"), until: Schema.DateTimeUtc }),
  /** Too many wrong codes overall; only the environment's own app can restore the device. */
  Schema.Struct({ state: Schema.Literal("stopped") }),
]);
export type VerificationCodeLock = typeof VerificationCodeLock.Type;
