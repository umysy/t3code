import type { AuthAccessStreamEvent } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  VerificationCodeConfirmInput,
  VerificationCodeDeviceId,
  VerificationCodeDeviceInput,
  VerificationCodeSettings,
} from "@t3tools/contracts/fork/verificationCode";
import {
  VerificationCodeEnrollmentError,
  VerificationCodeHostOnlyError,
} from "@t3tools/contracts/fork/verificationCode";
import * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import type * as HttpMethod from "effect/http/HttpMethod";
import * as Redacted from "effect/Redacted";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type { EnvironmentRegistry } from "../../connection/registry.ts";
import {
  type EnvironmentHttpAuthHeaders,
  executeConnectedEnvironmentHttpRequest,
} from "../../state/environmentHttpAuth.ts";
import type {
  makeEnvironmentHttpApiGroupClient,
  makeEnvironmentHttpApiUrlBuilder,
} from "../../rpc/http.ts";
import { createEnvironmentCommand, createEnvironmentQueryAtomFamily } from "../../state/runtime.ts";

/** The server only reads or writes a small file, so a longer wait means it is out of reach. */
const REQUEST_TIMEOUT_MS = 8_000;

const isRefusal = Schema.is(
  Schema.Union([VerificationCodeHostOnlyError, VerificationCodeEnrollmentError]),
);

type Urls = ReturnType<typeof makeEnvironmentHttpApiUrlBuilder>["verificationCode"];
type Client = Effect.Success<
  ReturnType<typeof makeEnvironmentHttpApiGroupClient<"verificationCode">>
>;

/** Keeps the refusals the environment declares, which a failed request would hide. */
const send = <A, E, R>(
  method: HttpMethod.HttpMethod,
  url: (urls: Urls) => string,
  request: (client: Client, headers: EnvironmentHttpAuthHeaders) => Effect.Effect<A, E, R>,
) =>
  executeConnectedEnvironmentHttpRequest({
    group: "verificationCode",
    method,
    url,
    timeoutMs: REQUEST_TIMEOUT_MS,
    request: ({ client, headers }) =>
      request(client, headers).pipe(
        Effect.map(Result.succeed),
        Effect.catchIf(isRefusal, (refusal) => Effect.succeed(Result.fail(refusal))),
      ),
  }).pipe(Effect.flatMap(Effect.fromResult));

const readSettings = send(
  "GET",
  (urls) => urls.settings(),
  (client, headers) => client.settings({ headers }),
);

const setDevice = (payload: VerificationCodeDeviceInput) =>
  send(
    "POST",
    (urls) => urls.setDevice(),
    (client, headers) => client.setDevice({ headers, payload }),
  );

/** Reads and changes which devices an environment asks for a verification code. */
export function createVerificationCodeAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | HttpClient.HttpClient | R, E>,
  accessChanges: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: null;
  }) => Atom.Atom<AsyncResult.AsyncResult<AuthAccessStreamEvent, unknown>>,
) {
  /** Null on environments that predate verification codes. */
  const settings = createEnvironmentQueryAtomFamily(runtime, {
    label: "fork:verification-code:settings",
    execute: (_input: null) =>
      readSettings.pipe(
        Effect.catchTags({
          RemoteEnvironmentAuthUndeclaredStatusError: (error) =>
            error.status === 404 ? Effect.succeed(null) : Effect.fail(error),
          // An environment without this path answers with its web app.
          RemoteEnvironmentAuthInvalidJsonError: () => Effect.succeed(null),
        }),
      ),
    staleTimeMs: 0,
    // Only the environment's own app sees devices, and it may also watch who has access.
    refreshTrigger: (target, query) =>
      Atom.make((get) =>
        AsyncResult.getOrElse(get(query), () => null)?.devices === undefined
          ? null
          : get(accessChanges(target)),
      ),
  });

  const change = <Input, A, F>(
    name: string,
    execute: (input: Input) => Effect.Effect<A, F, Effect.Services<ReturnType<typeof setDevice>>>,
  ) =>
    createEnvironmentCommand(runtime, {
      label: `fork:verification-code:${name}`,
      execute: (input: Input, registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
        execute(input).pipe(
          Effect.ensuring(
            Effect.sync(() => registry.refresh(settings({ environmentId, input: null }))),
          ),
        ),
    });

  return {
    settings,
    enroll: change("enroll", (_input: null) =>
      send(
        "POST",
        (urls) => urls.enroll(),
        (client, headers) => client.enroll({ headers }),
      ),
    ),
    confirm: change("confirm", (payload: VerificationCodeConfirmInput) =>
      send(
        "POST",
        (urls) => urls.confirm(),
        (client, headers) => client.confirm({ headers, payload }),
      ),
    ),
    turnOff: change("turn-off", (_input: null) =>
      send(
        "POST",
        (urls) => urls.turnOff(),
        (client, headers) => client.turnOff({ headers }),
      ),
    ),
    setDevice: change("set-device", setDevice),
    setReconnectMinutes: change("set-reconnect-minutes", (minutes: number) =>
      send(
        "POST",
        (urls) => urls.setReconnectMinutes(),
        (client, headers) => client.setReconnectMinutes({ headers, payload: { minutes } }),
      ),
    ),
    restoreDevice: change("restore-device", (id: VerificationCodeDeviceId) =>
      send(
        "POST",
        (urls) => urls.restoreDevice(),
        (client, headers) => client.restoreDevice({ headers, payload: { id } }),
      ),
    ),
    /** Lets the device that will use this pairing code in without a verification code. */
    exemptPairing: change("exempt-pairing", (credential: string) =>
      send(
        "POST",
        (urls) => urls.exemptPairing(),
        (client, headers) =>
          client.exemptPairing({
            headers,
            payload: { credential: Redacted.make(credential) },
          }),
      ),
    ),
    /** The same for a T3 Connect device that was just approved. */
    exemptConnectDevice: change("exempt-connect-device", (connectCode: string) =>
      readSettings.pipe(
        Effect.flatMap((current: VerificationCodeSettings) => {
          const device = current.devices?.find((entry) => entry.connectCode === connectCode);
          return device === undefined
            ? Effect.void
            : Effect.asVoid(setDevice({ id: device.id, codeRequired: false }));
        }),
      ),
    ),
  };
}
