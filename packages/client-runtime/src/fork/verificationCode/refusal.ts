import { msg } from "gt-i18n";

import type { RemoteEnvironmentAuthError } from "../../authorization/remote.ts";
import {
  type ConnectionAttemptError,
  ConnectionBlockedError,
  type SupervisorConnectionState,
} from "../../connection/model.ts";
import { translatableDetail } from "../../errors/translatable.ts";

export const verificationCodeRequiredError = (
  where: Pick<ConnectionBlockedError, "via" | "traceId"> = { via: "direct" },
) =>
  new ConnectionBlockedError({
    reason: "authentication",
    ...translatableDetail(msg("This device needs a verification code.")),
    ...where,
    hop: "server",
    failureCause: "verification_code_required",
  });

/** The pairing still works, but the host wants a verification code from this device first. */
export const isVerificationCodeRequired = (
  error: RemoteEnvironmentAuthError | ConnectionAttemptError,
): boolean =>
  error._tag === "EnvironmentAuthInvalidError"
    ? error.credentialFailureReason === "verification_code_required"
    : error._tag === "ConnectionBlockedError" &&
      error.failureCause === "verification_code_required";

/** Whether the environment shows as locked, also while it is being asked again. */
export const isLocked = (state: Pick<SupervisorConnectionState, "lastFailure">): boolean =>
  state.lastFailure !== null && isVerificationCodeRequired(state.lastFailure);
