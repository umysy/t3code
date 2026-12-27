import * as Schema from "effect/Schema";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import type * as Auth from "../environmentHttp.ts";
import {
  VerificationCodeConfirmInput,
  VerificationCodeDeviceId,
  VerificationCodeDeviceInput,
  VerificationCodeEnrollment,
  VerificationCodeEnrollmentError,
  VerificationCodeHostOnlyError,
  VerificationCodePairingInput,
  VerificationCodeReconnectInput,
  VerificationCodeRefusedError,
  VerificationCodeSettings,
  VerificationCodeUnlockInput,
  VerificationCodeUnlockResult,
} from "./verificationCode.ts";

export function verificationHttp(
  OptionalBearerHeaders: typeof Auth.OptionalBearerHeaders,
  EnvironmentAuthenticatedAuth: typeof Auth.EnvironmentAuthenticatedAuth,
  EnvironmentInternalError: typeof Auth.EnvironmentInternalError,
  EnvironmentAuthInvalidError: typeof Auth.EnvironmentAuthInvalidError,
) {
  const VerificationCodeSettingsErrors = [
    VerificationCodeHostOnlyError,
    EnvironmentInternalError,
  ] as const;

  /** Codes that paired devices enter before they can use this environment. */
  class EnvironmentVerificationCodeHttpApi extends HttpApiGroup.make("verificationCode")
    .add(
      HttpApiEndpoint.get("settings", "/api/auth/verification-code", {
        headers: OptionalBearerHeaders,
        success: VerificationCodeSettings,
        error: EnvironmentInternalError,
      }).middleware(EnvironmentAuthenticatedAuth),
    )
    .add(
      HttpApiEndpoint.post("enroll", "/api/auth/verification-code/enroll", {
        headers: OptionalBearerHeaders,
        success: VerificationCodeEnrollment,
        error: VerificationCodeSettingsErrors,
      }).middleware(EnvironmentAuthenticatedAuth),
    )
    .add(
      HttpApiEndpoint.post("confirm", "/api/auth/verification-code/confirm", {
        headers: OptionalBearerHeaders,
        payload: VerificationCodeConfirmInput,
        success: VerificationCodeSettings,
        error: [...VerificationCodeSettingsErrors, VerificationCodeEnrollmentError],
      }).middleware(EnvironmentAuthenticatedAuth),
    )
    .add(
      HttpApiEndpoint.post("turnOff", "/api/auth/verification-code/off", {
        headers: OptionalBearerHeaders,
        success: VerificationCodeSettings,
        error: VerificationCodeSettingsErrors,
      }).middleware(EnvironmentAuthenticatedAuth),
    )
    .add(
      HttpApiEndpoint.post("setDevice", "/api/auth/verification-code/device", {
        headers: OptionalBearerHeaders,
        payload: VerificationCodeDeviceInput,
        success: VerificationCodeSettings,
        error: VerificationCodeSettingsErrors,
      }).middleware(EnvironmentAuthenticatedAuth),
    )
    .add(
      HttpApiEndpoint.post("setReconnectMinutes", "/api/auth/verification-code/reconnect", {
        headers: OptionalBearerHeaders,
        payload: VerificationCodeReconnectInput,
        success: VerificationCodeSettings,
        error: VerificationCodeSettingsErrors,
      }).middleware(EnvironmentAuthenticatedAuth),
    )
    .add(
      HttpApiEndpoint.post("exemptPairing", "/api/auth/verification-code/pairing", {
        headers: OptionalBearerHeaders,
        payload: VerificationCodePairingInput,
        success: VerificationCodeSettings,
        error: VerificationCodeSettingsErrors,
      }).middleware(EnvironmentAuthenticatedAuth),
    )
    .add(
      HttpApiEndpoint.post("restoreDevice", "/api/auth/verification-code/device/restore", {
        headers: OptionalBearerHeaders,
        payload: Schema.Struct({ id: VerificationCodeDeviceId }),
        success: VerificationCodeSettings,
        error: VerificationCodeSettingsErrors,
      }).middleware(EnvironmentAuthenticatedAuth),
    )
    .add(
      // Without the usual middleware: a locked device is exactly what that refuses.
      HttpApiEndpoint.post("unlock", "/api/auth/verification-code/unlock", {
        headers: OptionalBearerHeaders,
        payload: VerificationCodeUnlockInput,
        success: VerificationCodeUnlockResult,
        error: [
          EnvironmentAuthInvalidError,
          VerificationCodeRefusedError,
          EnvironmentInternalError,
        ],
      }),
    ) {}

  return EnvironmentVerificationCodeHttpApi;
}
