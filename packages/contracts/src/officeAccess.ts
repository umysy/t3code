import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/** A device identity allowed to bypass office TOTP on the office origin. */
export const AuthOfficeTrustedDevice = Schema.Struct({
  proofKeyThumbprint: TrimmedNonEmptyString,
  verificationCode: TrimmedNonEmptyString,
  label: Schema.optionalKey(TrimmedNonEmptyString),
  addedAt: Schema.DateTimeUtc,
});
export type AuthOfficeTrustedDevice = typeof AuthOfficeTrustedDevice.Type;

export const AuthOfficeTrustedDeviceListResult = Schema.Struct({
  devices: Schema.Array(AuthOfficeTrustedDevice),
});
export type AuthOfficeTrustedDeviceListResult = typeof AuthOfficeTrustedDeviceListResult.Type;

export const AuthAddOfficeTrustedDeviceInput = Schema.Struct({
  proofKeyThumbprint: TrimmedNonEmptyString,
  label: Schema.optionalKey(TrimmedNonEmptyString),
});
export type AuthAddOfficeTrustedDeviceInput = typeof AuthAddOfficeTrustedDeviceInput.Type;

export const AuthAddOfficeTrustedDeviceResult = Schema.Struct({
  device: AuthOfficeTrustedDevice,
});
export type AuthAddOfficeTrustedDeviceResult = typeof AuthAddOfficeTrustedDeviceResult.Type;

export const AuthRemoveOfficeTrustedDeviceInput = Schema.Struct({
  proofKeyThumbprint: TrimmedNonEmptyString,
});
export type AuthRemoveOfficeTrustedDeviceInput = typeof AuthRemoveOfficeTrustedDeviceInput.Type;

export const AuthRemoveOfficeTrustedDeviceResult = Schema.Struct({
  removed: Schema.Boolean,
});
export type AuthRemoveOfficeTrustedDeviceResult = typeof AuthRemoveOfficeTrustedDeviceResult.Type;
