import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import type { RemoteEnvironmentAuthError } from "../../authorization/remote.ts";
import {
  type ConnectionAttemptError,
  ConnectionBlockedError,
  type SupervisorConnectionState,
} from "../../connection/model.ts";
import type { EnvironmentConnectionPresentation } from "../../connection/presentation.ts";
import {
  type MarkedText,
  markedTextEnglish,
  translatableDetail,
} from "../../errors/translatable.ts";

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

export const keepVerificationRefusal = (
  current: SupervisorConnectionState,
  next: SupervisorConnectionState,
) =>
  next.phase !== "connected" && isLocked(current) && !isLocked(next)
    ? { ...next, lastFailure: current.lastFailure }
    : next;

/** How a locked environment shows, or undefined. `error` is for apps that cannot enter a code. */
export const presentLock = (
  state: Pick<SupervisorConnectionState, "phase" | "lastFailure">,
  host: string | undefined,
): EnvironmentConnectionPresentation | undefined => {
  if (!isLocked(state) || state.phase === "offline" || state.phase === "available")
    return undefined;
  const text: MarkedText =
    host === undefined
      ? [msg("This device needs a verification code.")]
      : [
          msg`This device needs a code. Open T3 Code on ${{ host }} and set it to “No code needed”.`,
        ];
  return {
    phase: "error",
    error: markedTextEnglish(text),
    i18nError: text,
    traceId: state.lastFailure?.traceId ?? null,
    locked: true,
  };
};

export const lockedHeadline = (resolve: M) => resolve(msg("This device needs a code"));

export const lockedSteps = (host: string, resolve: M): string[] => [
  resolve(
    msg`On ${{ host }}, open Settings > Sharing & access and set this device to “No code needed”.`,
  ),
  resolve(msg("Then retry here. You don’t need to pair again.")),
];
