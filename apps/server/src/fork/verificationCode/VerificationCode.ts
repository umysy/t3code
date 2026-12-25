import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  type AuthClientMetadata,
  type AuthEnvironmentScope,
  AuthRelayReadScope,
  AuthRelayWriteScope,
  type VerificationCodeConfirmInput,
  type VerificationCodeDevice,
  type VerificationCodeDeviceId,
  VerificationCodeEnrollmentError,
  VerificationCodeHostOnlyError,
  VerificationCodeRefusedError,
} from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import type * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as PairingGrantStore from "../../auth/PairingGrantStore.ts";
import * as SessionStore from "../../auth/SessionStore.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as DeviceLocks from "./DeviceLocks.ts";
import { decodeTotpKey, encodeTotpKey, matchingTotpSteps, TOTP_KEY_BYTES } from "./totp.ts";

/** An unlocked device may work here, but not hand out access or change who has it. */
const WITHHELD_SCOPES: ReadonlySet<AuthEnvironmentScope> = new Set([
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthRelayReadScope,
  AuthRelayWriteScope,
]);

/** Variables of the office mode this replaced. They do nothing now. */
const LEGACY_VARIABLES = [
  "T3CODE_OFFICE_ORIGIN",
  "T3CODE_OFFICE_TOTP_SECRET",
  "T3CODE_DESKTOP_OFFICE_ORIGIN",
] as const;

export class VerificationCodeOperationError extends Schema.TaggedError<VerificationCodeOperationError>()(
  "VerificationCodeOperationError",
  {
    operation: Schema.Literals(["settings", "enroll", "change", "unlock"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Verification code operation failed: ${this.operation}.`;
  }
}

/** Who asks, and the request it asked with. */
export interface VerificationCodeCaller {
  readonly session: EnvironmentAuth.AuthenticatedSession;
  readonly request: HttpServerRequest.HttpServerRequest;
}

type HostOperationError = VerificationCodeHostOnlyError | VerificationCodeOperationError;

/** Settings of the codes paired devices enter, and unlocking with one. */
export class VerificationCode extends Context.Service<
  VerificationCode,
  {
    /** Lists devices, and the time they have to reconnect, only for the host's own app. */
    readonly settings: (caller: VerificationCodeCaller) => Effect.Effect<
      {
        readonly enabled: boolean;
        readonly legacyOfficeMode: boolean;
        readonly devices?: ReadonlyArray<VerificationCodeDevice>;
        readonly reconnectMinutes?: number;
      },
      VerificationCodeOperationError
    >;
    /** Makes a key to add to an authenticator app. Nothing changes until `confirm`. */
    readonly enroll: (caller: VerificationCodeCaller) => Effect.Effect<
      {
        readonly enrollmentId: string;
        readonly secret: Redacted.Redacted<string>;
      },
      HostOperationError
    >;
    /** Requires codes from now on, once a code proves the app holds the new key. */
    readonly confirm: (
      caller: VerificationCodeCaller,
      input: VerificationCodeConfirmInput,
    ) => Effect.Effect<void, HostOperationError | VerificationCodeEnrollmentError>;
    readonly turnOff: (caller: VerificationCodeCaller) => Effect.Effect<void, HostOperationError>;
    readonly setCodeRequired: (
      caller: VerificationCodeCaller,
      device: VerificationCodeDeviceId,
      required: boolean,
    ) => Effect.Effect<void, HostOperationError>;
    /** How long an unlocked device may be disconnected before it needs a new code. */
    readonly setReconnectMinutes: (
      caller: VerificationCodeCaller,
      minutes: number,
    ) => Effect.Effect<void, HostOperationError>;
    /** Makes the device that will spend this unused pairing code need no code. */
    readonly exemptPairing: (
      caller: VerificationCodeCaller,
      pairingCode: string,
    ) => Effect.Effect<void, VerificationCodeHostOnlyError>;
    /** Lets a device that was stopped for too many wrong codes try again. */
    readonly restore: (
      caller: VerificationCodeCaller,
      device: VerificationCodeDeviceId,
    ) => Effect.Effect<void, HostOperationError>;
    /** Opens a session for the calling device, which works until the device locks. */
    readonly unlock: (
      caller: VerificationCodeCaller,
      client: AuthClientMetadata,
      code: string,
    ) => Effect.Effect<
      {
        readonly session: SessionStore.IssuedSession;
        readonly wrongCodes: number;
        readonly reconnectMinutes: number;
      },
      VerificationCodeRefusedError | VerificationCodeOperationError
    >;
  }
>()("t3/fork/verificationCode/VerificationCode") {}

const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const locks = yield* DeviceLocks.DeviceLocks;
  const sessions = yield* SessionStore.SessionStore;
  const pairingGrants = yield* PairingGrantStore.PairingGrantStore;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const legacyOfficeMode = yield* Effect.forEach(LEGACY_VARIABLES, (name) =>
    Config.String(name).pipe(Config.option, Effect.orDie),
  ).pipe(Effect.map((values) => values.some(Option.isSome)));
  let pending: { readonly id: string; readonly key: string } | undefined;

  const callerOf = (session: EnvironmentAuth.AuthenticatedSession): DeviceLocks.PairedCaller => ({
    sessionId: session.sessionId,
    subject: session.subject,
    proofKeyThumbprint: session.proofKeyThumbprint,
  });

  const requireHostApp = ({ session, request }: VerificationCodeCaller) =>
    locks.isHostApp(callerOf(session), request) && session.scopes.includes(AuthAccessWriteScope)
      ? Effect.void
      : Effect.fail(new VerificationCodeHostOnlyError({}));

  const failed = (operation: VerificationCodeOperationError["operation"]) =>
    Effect.mapError((cause: unknown) => new VerificationCodeOperationError({ operation, cause }));

  /** Every paired device once, however many sessions it holds. */
  const listDevices = Effect.fn("VerificationCode.listDevices")(function* () {
    const state = yield* locks.state;
    const now = (yield* DateTime.now).epochMilliseconds;
    const devices = new Map<
      VerificationCodeDeviceId,
      Pick<VerificationCodeDevice, "client" | "connectCode" | "linkedEnvironment">
    >();
    const active = yield* sessions.listActive();
    for (const session of active.toSorted(
      (left, right) => right.issuedAt.epochMilliseconds - left.issuedAt.epochMilliseconds,
    )) {
      if (DeviceLocks.isHostSubject(session.subject)) continue;
      const id = DeviceLocks.deviceIdOf({
        sessionId: session.sessionId,
        proofKeyThumbprint: Option.getOrUndefined(
          yield* sessions.proofKeyThumbprintOf(session.sessionId),
        ),
      });
      if (devices.has(id)) continue;
      devices.set(id, {
        client: session.client,
        linkedEnvironment: session.subject === DeviceLocks.MCP_CLIENT_SUBJECT,
      });
    }
    // A T3 Connect device stays paired between its short sessions.
    for (const device of yield* pairingGrants.listConnectDevices()) {
      const id = DeviceLocks.deviceIdOfKey(device.proofKeyThumbprint);
      devices.set(id, {
        ...(device.client ? { client: device.client } : {}),
        linkedEnvironment: false,
        ...devices.get(id),
        connectCode: device.verificationCode,
      });
    }
    return [...devices].map(([id, device]): VerificationCodeDevice => {
      const tries = state?.tries[id];
      return {
        id,
        ...device,
        codeRequired: state !== undefined && !state.exemptDevices.includes(id),
        stopped: tries?.stopped === true,
        wrongCodes: tries === undefined ? 0 : DeviceLocks.wrongCodesOf(tries, now).length,
      };
    });
  });

  const settings: VerificationCode["Service"]["settings"] = Effect.fn("VerificationCode.settings")(
    function* (caller) {
      const state = yield* locks.state;
      const isHost = yield* requireHostApp(caller).pipe(Effect.isSuccess);
      return {
        enabled: state !== undefined,
        legacyOfficeMode,
        ...(isHost
          ? {
              devices: yield* listDevices(),
              reconnectMinutes: DeviceLocks.reconnectMinutesOf(state),
            }
          : {}),
      };
    },
    failed("settings"),
  );

  const enroll: VerificationCode["Service"]["enroll"] = Effect.fn("VerificationCode.enroll")(
    function* (caller) {
      yield* requireHostApp(caller);
      pending = yield* Effect.all({
        id: random.uuidV4(),
        key: random.randomBytes(TOTP_KEY_BYTES).pipe(Effect.map(encodeTotpKey)),
      }).pipe(failed("enroll"));
      return { enrollmentId: pending.id, secret: Redacted.make(pending.key) };
    },
  );

  const confirm: VerificationCode["Service"]["confirm"] = Effect.fn("VerificationCode.confirm")(
    function* (caller, input) {
      yield* requireHostApp(caller);
      const enrollment = pending;
      const key = enrollment && decodeTotpKey(enrollment.key);
      if (enrollment?.id !== input.enrollmentId || key === undefined) {
        return yield* new VerificationCodeEnrollmentError({ reason: "enrollment_replaced" });
      }
      const now = yield* DateTime.now;
      const acceptedStep = matchingTotpSteps(key, input.code, now.epochMilliseconds)[0];
      if (acceptedStep === undefined) {
        return yield* new VerificationCodeEnrollmentError({ reason: "wrong_code" });
      }
      yield* locks
        .turnOn({
          key: enrollment.key,
          acceptedStep,
          ...(input.exemptDevices ? { exemptDevices: input.exemptDevices } : {}),
        })
        .pipe(failed("change"));
      if (pending === enrollment) pending = undefined;
      // New T3 Connect devices wait for approval from now on. The setting makes apps show them.
      yield* serverSettings
        .updateSettings({ requireConnectDeviceApproval: true })
        .pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not turn on T3 Connect device approval.", { cause }),
          ),
        );
    },
  );

  const turnOff: VerificationCode["Service"]["turnOff"] = (caller) =>
    requireHostApp(caller).pipe(Effect.andThen(locks.turnOff.pipe(failed("change"))));

  const setCodeRequired: VerificationCode["Service"]["setCodeRequired"] = (
    caller,
    device,
    required,
  ) =>
    requireHostApp(caller).pipe(
      Effect.andThen(locks.setCodeRequired(device, required).pipe(failed("change"))),
    );

  const setReconnectMinutes: VerificationCode["Service"]["setReconnectMinutes"] = (
    caller,
    minutes,
  ) =>
    requireHostApp(caller).pipe(
      Effect.andThen(locks.setReconnectMinutes(minutes).pipe(failed("change"))),
    );

  const exemptPairing: VerificationCode["Service"]["exemptPairing"] = (caller, pairingCode) =>
    requireHostApp(caller).pipe(Effect.andThen(locks.exemptPairing(pairingCode)));

  const restore: VerificationCode["Service"]["restore"] = (caller, device) =>
    requireHostApp(caller).pipe(Effect.andThen(locks.restore(device).pipe(failed("change"))));

  const unlock: VerificationCode["Service"]["unlock"] = Effect.fn("VerificationCode.unlock")(
    function* ({ session, request }, client, code) {
      const caller = callerOf(session);
      const lock = yield* locks.lockOf(caller, request).pipe(failed("unlock"));
      if (lock === undefined || caller.subject === DeviceLocks.UNLOCKED_SUBJECT) {
        return yield* new VerificationCodeRefusedError({
          reason: "not_required",
          lock: { state: "locked" },
          triesLeft: 0,
        });
      }
      const issue = sessions.issue({
        subject: DeviceLocks.UNLOCKED_SUBJECT,
        method: session.method,
        ttl: DeviceLocks.UNLOCK_TTL,
        scopes: session.scopes.filter((scope) => !WITHHELD_SCOPES.has(scope)),
        client,
        ...(session.proofKeyThumbprint ? { proofKeyThumbprint: session.proofKeyThumbprint } : {}),
      });
      return yield* locks
        .unlock(caller, code, issue)
        .pipe(
          Effect.mapError((error) =>
            error._tag === "VerificationCodeRefusedError"
              ? error
              : new VerificationCodeOperationError({ operation: "unlock", cause: error }),
          ),
        );
    },
  );

  return VerificationCode.of({
    settings,
    enroll,
    confirm,
    turnOff,
    setCodeRequired,
    setReconnectMinutes,
    exemptPairing,
    restore,
    unlock,
  });
});

export const layer = Layer.effect(VerificationCode, make);
