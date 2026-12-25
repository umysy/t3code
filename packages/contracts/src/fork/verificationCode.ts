import * as Schema from "effect/Schema";

import { AuthClientMetadata } from "../auth.ts";
import { NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "../baseSchemas.ts";
import { VerificationCodeLock } from "./verificationCodeLock.ts";

/**
 * How long an unlocked device may be disconnected before it needs a new code, until its host
 * chooses another time. Devices also use it with a host that predates the choice.
 * `docs/user/verification-codes.md` tells users this time.
 */
export const DEFAULT_VERIFICATION_CODE_RECONNECT_MINUTES = 2;

/** A paired device: every session of one device key, or one session that has no key. */
export const VerificationCodeDeviceId = TrimmedNonEmptyString.pipe(
  Schema.brand("VerificationCodeDeviceId"),
);
export type VerificationCodeDeviceId = typeof VerificationCodeDeviceId.Type;

export const VerificationCodeDevice = Schema.Struct({
  id: VerificationCodeDeviceId,
  client: Schema.optionalKey(AuthClientMetadata),
  /** What T3 Connect showed when this device asked to connect. */
  connectCode: Schema.optionalKey(TrimmedNonEmptyString),
  /** Another environment that runs agents here. It has no screen to enter a code on. */
  linkedEnvironment: Schema.Boolean,
  codeRequired: Schema.Boolean,
  stopped: Schema.Boolean,
  /** Within the last 30 days. */
  wrongCodes: NonNegativeInt,
});
export type VerificationCodeDevice = typeof VerificationCodeDevice.Type;

export const VerificationCodeSettings = Schema.Struct({
  enabled: Schema.Boolean,
  /** The environment still has variables of the office mode this replaced. */
  legacyOfficeMode: Schema.Boolean,
  /** Absent unless the caller is the environment's own app, the only one that may change these. */
  devices: Schema.optionalKey(Schema.Array(VerificationCodeDevice)),
  /** Sent along with `devices`. */
  reconnectMinutes: Schema.optionalKey(PositiveInt),
});
export type VerificationCodeSettings = typeof VerificationCodeSettings.Type;

const VerificationCode = Schema.String.check(Schema.isPattern(/^\d{6}$/));

export const VerificationCodeEnrollment = Schema.Struct({
  enrollmentId: TrimmedNonEmptyString,
  /** The Base32 key the authenticator app stores. Never readable again. */
  secret: Schema.RedactedFromValue(TrimmedNonEmptyString),
});
export type VerificationCodeEnrollment = typeof VerificationCodeEnrollment.Type;

export const VerificationCodeConfirmInput = Schema.Struct({
  enrollmentId: TrimmedNonEmptyString,
  code: VerificationCode,
  /** Devices that need no code. Omit to keep the current choice. */
  exemptDevices: Schema.optionalKey(Schema.Array(VerificationCodeDeviceId)),
});
export type VerificationCodeConfirmInput = typeof VerificationCodeConfirmInput.Type;

export const VerificationCodeDeviceInput = Schema.Struct({
  id: VerificationCodeDeviceId,
  codeRequired: Schema.Boolean,
});
export type VerificationCodeDeviceInput = typeof VerificationCodeDeviceInput.Type;

export const VerificationCodeReconnectInput = Schema.Struct({
  minutes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 })),
});
export type VerificationCodeReconnectInput = typeof VerificationCodeReconnectInput.Type;

/** A pairing code nobody used yet, for a device that needs no verification code. */
export const VerificationCodePairingInput = Schema.Struct({
  credential: Schema.RedactedFromValue(TrimmedNonEmptyString),
});
export type VerificationCodePairingInput = typeof VerificationCodePairingInput.Type;

/** Only the environment's own app may see or change these settings. */
export class VerificationCodeHostOnlyError extends Schema.TaggedError<VerificationCodeHostOnlyError>()(
  "VerificationCodeHostOnlyError",
  {},
  { httpApiStatus: 403 },
) {
  override get message(): string {
    return "Open T3 Code on the environment's own machine to change this.";
  }
}

export class VerificationCodeEnrollmentError extends Schema.TaggedError<VerificationCodeEnrollmentError>()(
  "VerificationCodeEnrollmentError",
  { reason: Schema.Literals(["wrong_code", "enrollment_replaced"]) },
  { httpApiStatus: 400 },
) {
  override get message(): string {
    return this.reason === "wrong_code"
      ? "That code does not match. Enter the code the authenticator app shows now."
      : "This setup was replaced by a newer one. Start again.";
  }
}

export const VerificationCodeUnlockInput = Schema.Struct({ code: VerificationCode });
export type VerificationCodeUnlockInput = typeof VerificationCodeUnlockInput.Type;

export const VerificationCodeUnlockResult = Schema.Struct({
  /** Replaces the pairing credential until the device locks. Absent when it is set as a cookie. */
  accessToken: Schema.optionalKey(Schema.RedactedFromValue(TrimmedNonEmptyString)),
  /** How long that token outlives its last connection. Absent on hosts that predate the choice. */
  reconnectMinutes: Schema.optionalKey(PositiveInt),
  expiresAt: Schema.DateTimeUtc,
  /** Entered on this device since it was last unlocked. */
  wrongCodes: NonNegativeInt,
});
export type VerificationCodeUnlockResult = typeof VerificationCodeUnlockResult.Type;

export class VerificationCodeRefusedError extends Schema.TaggedError<VerificationCodeRefusedError>()(
  "VerificationCodeRefusedError",
  {
    /** `blocked` codes were not checked; `lock` says why. */
    reason: Schema.Literals(["wrong_code", "code_already_used", "blocked", "not_required"]),
    lock: VerificationCodeLock,
    triesLeft: NonNegativeInt,
  },
  { httpApiStatus: 403 },
) {
  override get message(): string {
    return `The verification code was refused (${this.reason}).`;
  }
}
