import * as Effect from "effect/Effect";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import type * as Auth from "../../auth/EnvironmentAuth.ts";
import { unlockedCookieName } from "../../auth/utils.ts";
import type { DeviceLocks } from "./DeviceLocks.ts";

export function verificationGuard(
  deviceLocks: DeviceLocks["Service"],
  cookieName: string,
  authenticatePairedRequest: Auth.EnvironmentAuth["Service"]["authenticatePairedClient"],
  {
    ServerAuthVerificationCodeError,
    ServerAuthInvalidCredentialError,
    isServerAuthCredentialError,
  }: Pick<
    typeof Auth,
    | "ServerAuthVerificationCodeError"
    | "ServerAuthInvalidCredentialError"
    | "isServerAuthCredentialError"
  >,
) {
  type LockableSession = Pick<
    Auth.AuthenticatedSession,
    "sessionId" | "subject" | "proofKeyThumbprint"
  > & { readonly peerLink?: boolean };
  const lockOf = (session: LockableSession, request: HttpServerRequest.HttpServerRequest) =>
    deviceLocks
      .lockOf({ ...session, proofKeyThumbprint: session.proofKeyThumbprint }, request)
      .pipe(Effect.mapError((cause) => new ServerAuthVerificationCodeError({ cause })));
  const requireUnlocked = <S extends LockableSession>(
    session: S,
    request: HttpServerRequest.HttpServerRequest,
  ) =>
    lockOf(session, request).pipe(
      Effect.flatMap((lock) =>
        lock === undefined
          ? Effect.succeed(session)
          : Effect.fail(
              new ServerAuthInvalidCredentialError({
                credentialFailureReason: "verification_code_required",
              }),
            ),
      ),
    );

  // A browser keeps its unlocked session in a second cookie, beside its pairing. The
  // pairing is what counts again once that session locked.
  const authenticateUnlockedCookie = Effect.fnUntraced(
    function* (request: HttpServerRequest.HttpServerRequest) {
      const token = request.cookies[unlockedCookieName(cookieName)];
      if (token === undefined || request.headers.authorization !== undefined) return undefined;
      const unlockedRequest: HttpServerRequest.HttpServerRequest = Object.create(request, {
        cookies: { value: { [cookieName]: token } },
      });
      return yield* requireUnlocked(yield* authenticatePairedRequest(unlockedRequest), request);
    },
    Effect.catchIf(isServerAuthCredentialError, () => Effect.undefined),
  );

  const authenticateRequest = Effect.fnUntraced(function* (
    request: HttpServerRequest.HttpServerRequest,
  ) {
    return (
      (yield* authenticateUnlockedCookie(request)) ??
      (yield* requireUnlocked(yield* authenticatePairedRequest(request), request))
    );
  });

  return { lockOf, requireUnlocked, authenticateUnlockedCookie, authenticateRequest };
}
