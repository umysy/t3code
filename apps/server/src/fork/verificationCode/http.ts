import {
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
} from "@t3tools/contracts/environmentHttp";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Cookies from "effect/http/Cookies";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import {
  annotateEnvironmentRequest,
  failEnvironmentAuthInvalid,
  failEnvironmentInternal,
} from "../../auth/http.ts";
import * as SessionStore from "../../auth/SessionStore.ts";
import { deriveAuthClientMetadata, unlockedCookieName } from "../../auth/utils.ts";
import { requestUrl } from "../../requestUrl.ts";
import * as VerificationCode from "./VerificationCode.ts";

// The key and the unlocked session are credentials.
const noStore = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(
    HttpServerResponse.setHeaders(response, { "cache-control": "no-store", pragma: "no-cache" }),
  ),
);

const caller = Effect.gen(function* () {
  const principal = yield* EnvironmentAuthenticatedPrincipal;
  const request = yield* HttpServerRequest.HttpServerRequest;
  return { session: { ...principal, scopes: [...principal.scopes] }, request };
});

const operationFailed = {
  VerificationCodeOperationError: (error: VerificationCode.VerificationCodeOperationError) =>
    failEnvironmentInternal("internal_error", error),
};

/** Sent only while the browser runs; the server forgets the session soon after it disconnects. */
const appendUnlockedCookie = (
  request: HttpServerRequest.HttpServerRequest,
  cookieName: string,
  token: string,
) =>
  Effect.fromResult(
    Cookies.set(Cookies.empty, unlockedCookieName(cookieName), token, {
      httpOnly: true,
      path: "/",
      sameSite: "lax",
      secure: Option.exists(requestUrl(request), (url) => url.protocol === "https:"),
    }),
  ).pipe(
    Effect.catch(() => failEnvironmentInternal("browser_session_cookie_failed")),
    Effect.flatMap((cookies) =>
      HttpEffect.appendPreResponseHandler((_request, response) =>
        Effect.succeed(HttpServerResponse.mergeCookies(response, cookies)),
      ),
    ),
  );

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "verificationCode",
  Effect.fnUntraced(function* (handlers) {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const sessions = yield* SessionStore.SessionStore;
    const verificationCode = yield* VerificationCode.VerificationCode;

    return handlers
      .handle(
        "settings",
        Effect.fn("environment.verificationCode.settings")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          return yield* verificationCode.settings(yield* caller);
        }, Effect.catchTags(operationFailed)),
      )
      .handle(
        "enroll",
        Effect.fn("environment.verificationCode.enroll")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* noStore;
          return yield* verificationCode.enroll(yield* caller);
        }, Effect.catchTags(operationFailed)),
      )
      .handle(
        "confirm",
        Effect.fn("environment.verificationCode.confirm")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          const from = yield* caller;
          yield* verificationCode.confirm(from, args.payload);
          return yield* verificationCode.settings(from);
        }, Effect.catchTags(operationFailed)),
      )
      .handle(
        "turnOff",
        Effect.fn("environment.verificationCode.turnOff")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          const from = yield* caller;
          yield* verificationCode.turnOff(from);
          return yield* verificationCode.settings(from);
        }, Effect.catchTags(operationFailed)),
      )
      .handle(
        "setDevice",
        Effect.fn("environment.verificationCode.setDevice")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          const from = yield* caller;
          yield* verificationCode.setCodeRequired(from, args.payload.id, args.payload.codeRequired);
          return yield* verificationCode.settings(from);
        }, Effect.catchTags(operationFailed)),
      )
      .handle(
        "setReconnectMinutes",
        Effect.fn("environment.verificationCode.setReconnectMinutes")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          const from = yield* caller;
          yield* verificationCode.setReconnectMinutes(from, args.payload.minutes);
          return yield* verificationCode.settings(from);
        }, Effect.catchTags(operationFailed)),
      )
      .handle(
        "exemptPairing",
        Effect.fn("environment.verificationCode.exemptPairing")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          const from = yield* caller;
          yield* verificationCode.exemptPairing(from, Redacted.value(args.payload.credential));
          return yield* verificationCode.settings(from);
        }, Effect.catchTags(operationFailed)),
      )
      .handle(
        "restoreDevice",
        Effect.fn("environment.verificationCode.restoreDevice")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          const from = yield* caller;
          yield* verificationCode.restore(from, args.payload.id);
          return yield* verificationCode.settings(from);
        }, Effect.catchTags(operationFailed)),
      )
      .handle(
        "unlock",
        Effect.fn("environment.verificationCode.unlock")(
          function* (args) {
            yield* annotateEnvironmentRequest(args.endpoint.identifier);
            yield* noStore;
            const request = yield* HttpServerRequest.HttpServerRequest;
            const paired = yield* auth.authenticatePairedClient(request);
            const { session, wrongCodes, reconnectMinutes } = yield* verificationCode.unlock(
              { session: paired, request },
              deriveAuthClientMetadata({ request }),
              args.payload.code,
            );
            const result = { expiresAt: DateTime.toUtc(session.expiresAt), wrongCodes };
            if (session.method === "browser-session-cookie") {
              yield* appendUnlockedCookie(request, sessions.cookieName, session.token);
              return result;
            }
            return { ...result, reconnectMinutes, accessToken: Redacted.make(session.token) };
          },
          Effect.catchTags({
            ...operationFailed,
            ServerAuthMissingCredentialError: () =>
              failEnvironmentAuthInvalid("missing_credential"),
            ServerAuthInvalidCredentialError: (error) =>
              failEnvironmentAuthInvalid(
                "invalid_credential",
                EnvironmentAuth.serverAuthDpopFailureReason(error),
                EnvironmentAuth.serverAuthCredentialFailureReason(error),
              ),
          }),
          Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
            failEnvironmentInternal("internal_error", error),
          ),
        ),
      );
  }),
).pipe(Layer.provide(VerificationCode.layer));
