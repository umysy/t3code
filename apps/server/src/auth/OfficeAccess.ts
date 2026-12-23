import {
  AuthAccessReadScope,
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type AuthAddOfficeTrustedDeviceInput,
  type AuthEnvironmentScope,
  AuthOfficeTrustedDevice,
  type AuthSessionId,
  connectDeviceVerificationCode,
} from "@t3tools/contracts";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";

import { requestUrl } from "../requestUrl.ts";
import { decodeOfficeAuthenticatorSecret, makeOfficeCodeVerifier } from "./OfficeCode.ts";
import { DESKTOP_BOOTSTRAP_SUBJECT } from "./PairingGrantStore.ts";
import type * as ServerSecretStore from "./ServerSecretStore.ts";
import { isLoopbackPeerRequest } from "./utils.ts";

export const OFFICE_SESSION_SUBJECT = "office-browser-session";
export const OFFICE_SESSION_TTL = Duration.hours(8);
export const OFFICE_SESSION_SCOPES = [
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  AuthFilesystemReadScope,
] as const;

const TRUSTED_DEVICES_SECRET_NAME = "office-trusted-devices.json";
const StoredOfficeTrustedDevice = Schema.Struct({
  proofKeyThumbprint: Schema.String,
  verificationCode: Schema.String,
  label: Schema.optionalKey(Schema.String),
  addedAt: Schema.DateTimeUtcFromString,
});
const TrustedDevicesJson = Schema.fromJsonString(Schema.Array(StoredOfficeTrustedDevice));
const decodeTrustedDevices = Schema.decodeUnknownEffect(TrustedDevicesJson);
const encodeTrustedDevices = Schema.encodeUnknownEffect(TrustedDevicesJson);
const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

const OFFICE_SOCKET_CONNECT_WINDOW_MS = 60_000;

const normalizeHostname = (hostname: string) => hostname.toLowerCase().replace(/\.+$/, "");

const isOfficeTrustedManagementPath = (request: HttpServerRequest.HttpServerRequest) =>
  Option.exists(
    requestUrl(request),
    (url) =>
      url.pathname === "/api/auth/session" ||
      url.pathname === "/api/auth/office-trusted-devices" ||
      url.pathname === "/api/auth/office-trusted-devices/add" ||
      url.pathname === "/api/auth/office-trusted-devices/remove",
  );

export class OfficeTrustedAdminRequiredError extends Schema.TaggedError<OfficeTrustedAdminRequiredError>()(
  "ServerAuthOfficeTrustedAdminRequiredError",
  {},
) {
  override get message(): string {
    return "Only the designated local administrator device can manage office trusted devices.";
  }
}

export interface OfficeAccessSessionLike {
  readonly sessionId: AuthSessionId;
  readonly subject: string;
  readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
  readonly proofKeyThumbprint?: string;
}

export const makeOfficeAccess = Effect.fn("OfficeAccess.make")(function* (
  secretStore: ServerSecretStore.ServerSecretStore["Service"],
) {
  const configuredOfficeOrigin = yield* Config.String("T3CODE_OFFICE_ORIGIN").pipe(
    Config.option,
    Effect.orDie,
  );
  const configuredOfficeSecret = yield* Config.Redacted("T3CODE_OFFICE_TOTP_SECRET").pipe(
    Config.option,
    Effect.orDie,
  );
  const configuredOfficeAdminThumbprint = yield* Config.String(
    "T3CODE_OFFICE_TRUSTED_ADMIN_THUMBPRINT",
  ).pipe(
    Config.option,
    Effect.map(
      Option.flatMap((value) => {
        const trimmed = value.trim();
        return trimmed.length > 0 ? Option.some(trimmed) : Option.none();
      }),
    ),
    Effect.orDie,
  );
  const allowLocalAdmin = yield* Config.Boolean("T3CODE_OFFICE_ALLOW_LOCAL_ADMIN").pipe(
    Config.withDefault(false),
    Effect.orDie,
  );
  const allowLoopbackBypass = yield* Config.Boolean("T3CODE_OFFICE_ALLOW_LOOPBACK_BYPASS").pipe(
    Config.withDefault(false),
    Effect.orDie,
  );

  const officeOrigin = Option.flatMap(configuredOfficeOrigin, (value) =>
    Option.fromNullishOr(URL.parse(value)),
  );
  const officeSecret = Option.flatMap(configuredOfficeSecret, (value) =>
    Option.fromNullishOr(decodeOfficeAuthenticatorSecret(Redacted.value(value))),
  );
  if (
    (Option.isSome(configuredOfficeOrigin) || Option.isSome(configuredOfficeSecret)) &&
    (!Option.exists(
      officeOrigin,
      (url) => url.protocol === "https:" && url.href === new URL("/", url.origin).href,
    ) ||
      Option.isNone(officeSecret))
  ) {
    return yield* Effect.die(
      new Error(
        "Office access requires an HTTPS origin and a 32-character Base32 authenticator secret.",
      ),
    );
  }

  const startedAt = yield* DateTime.now;
  const verifyTotp = Option.map(officeSecret, (secret) =>
    makeOfficeCodeVerifier(secret, startedAt.epochMilliseconds),
  );
  const officeSessions = new Map<
    AuthSessionId,
    { expiresAt: number; connectBy: number; connected: boolean }
  >();
  const trustedDevicesLock = yield* Semaphore.make(1);
  let cachedTrustedDevices: ReadonlyArray<AuthOfficeTrustedDevice> | undefined;
  let cachedTrustedThumbprints: ReadonlySet<string> | undefined;

  const setTrustedDevicesCache = (devices: ReadonlyArray<AuthOfficeTrustedDevice>) => {
    cachedTrustedDevices = devices;
    cachedTrustedThumbprints = new Set(devices.map((device) => device.proofKeyThumbprint));
  };

  const readTrustedDevices = Effect.fnUntraced(function* () {
    if (cachedTrustedDevices !== undefined) return cachedTrustedDevices;
    const stored = yield* secretStore.get(TRUSTED_DEVICES_SECRET_NAME);
    const devices = Option.isNone(stored)
      ? ([] as ReadonlyArray<AuthOfficeTrustedDevice>)
      : yield* decodeTrustedDevices(textDecoder.decode(stored.value));
    setTrustedDevicesCache(devices);
    return devices;
  });

  const writeTrustedDevices = Effect.fnUntraced(function* (
    devices: ReadonlyArray<AuthOfficeTrustedDevice>,
  ) {
    const encoded = yield* encodeTrustedDevices(devices);
    yield* secretStore.set(TRUSTED_DEVICES_SECRET_NAME, textEncoder.encode(encoded));
    setTrustedDevicesCache(devices);
  });

  const isConfiguredOfficeOrigin = (request: HttpServerRequest.HttpServerRequest) =>
    Option.exists(officeOrigin, (office) =>
      Option.exists(
        requestUrl(request),
        (url) =>
          url.protocol === office.protocol &&
          normalizeHostname(url.hostname) === normalizeHostname(office.hostname) &&
          url.port === office.port,
      ),
    );

  const isLoopbackRequest = (request: HttpServerRequest.HttpServerRequest) =>
    Option.exists(requestUrl(request), (url) =>
      isLocalLoopbackHost(normalizeHostname(url.hostname)),
    );

  // Default-deny policy: once office mode is enabled, every request is governed by
  // office policy (no implicit Host: localhost bypass unless explicitly opted in).
  const isOfficeProtectedRequest = (request: HttpServerRequest.HttpServerRequest) => {
    if (Option.isNone(officeOrigin)) return false;
    if (allowLoopbackBypass && isLoopbackRequest(request)) return false;
    return true;
  };

  // The desktop app that launched this server has no DPoP key to trust. Any client can send a
  // loopback Host, so its launch credential also has to arrive from a loopback peer.
  const isSameMachineRequest = (request: HttpServerRequest.HttpServerRequest) =>
    isLoopbackRequest(request) && isLoopbackPeerRequest(request);

  const isOfficeTrustedDeviceAdmin = (
    session: Pick<OfficeAccessSessionLike, "proofKeyThumbprint" | "subject">,
    request?: HttpServerRequest.HttpServerRequest,
  ) =>
    session.subject !== OFFICE_SESSION_SUBJECT &&
    (Option.exists(
      configuredOfficeAdminThumbprint,
      (thumbprint) => session.proofKeyThumbprint === thumbprint,
    ) ||
      (allowLocalAdmin && request !== undefined && isLoopbackRequest(request)));

  const canManageOfficeTrustedDevices = (
    session: Pick<OfficeAccessSessionLike, "proofKeyThumbprint" | "subject" | "scopes">,
    request?: HttpServerRequest.HttpServerRequest,
  ) =>
    isOfficeTrustedDeviceAdmin(session, request) &&
    session.scopes !== undefined &&
    session.scopes.includes(AuthAccessReadScope);

  const isTrustedThumbprint = (proofKeyThumbprint: string) =>
    cachedTrustedThumbprints !== undefined
      ? Effect.succeed(cachedTrustedThumbprints.has(proofKeyThumbprint))
      : readTrustedDevices().pipe(
          trustedDevicesLock.withPermits(1),
          Effect.map(() => cachedTrustedThumbprints?.has(proofKeyThumbprint) ?? false),
        );

  const verifyOfficeRequestCode = (
    request: HttpServerRequest.HttpServerRequest,
    credential: string,
    nowMs: number,
  ) =>
    isConfiguredOfficeOrigin(request) &&
    Option.exists(officeOrigin, (url) => request.headers.origin === url.origin) &&
    Option.exists(verifyTotp, (verify) => verify(credential, nowMs));

  const registerOfficeSession = (sessionId: AuthSessionId, expiresAtMs: number, nowMs: number) => {
    for (const [id, active] of officeSessions) {
      if (active.expiresAt <= nowMs) officeSessions.delete(id);
    }
    officeSessions.set(sessionId, {
      expiresAt: expiresAtMs,
      connectBy: nowMs + OFFICE_SOCKET_CONNECT_WINDOW_MS,
      connected: false,
    });
  };

  const claimOfficeSocket = Effect.fn("OfficeAccess.claimOfficeSocket")(function* (
    session: Pick<OfficeAccessSessionLike, "sessionId" | "subject">,
  ) {
    if (session.subject !== OFFICE_SESSION_SUBJECT) return true;
    const now = yield* DateTime.now;
    const active = officeSessions.get(session.sessionId);
    if (active === undefined || active.connected || active.connectBy <= now.epochMilliseconds) {
      return false;
    }
    active.connected = true;
    return true;
  });

  const closeOfficeSocket = (session: Pick<OfficeAccessSessionLike, "sessionId" | "subject">) =>
    Effect.sync(() => {
      if (session.subject === OFFICE_SESSION_SUBJECT) officeSessions.delete(session.sessionId);
    });

  const isSessionAllowedForRequest = Effect.fnUntraced(function* (
    request: HttpServerRequest.HttpServerRequest,
    session: Pick<OfficeAccessSessionLike, "sessionId" | "subject" | "proofKeyThumbprint">,
  ) {
    const officeSession = session.subject === OFFICE_SESSION_SUBJECT;
    if (officeSession) {
      if (!isConfiguredOfficeOrigin(request)) return false;
      const active = officeSessions.get(session.sessionId);
      const now = yield* DateTime.now;
      return active !== undefined && (active.connected || active.connectBy > now.epochMilliseconds);
    }
    if (!isOfficeProtectedRequest(request)) return true;
    if (session.proofKeyThumbprint === undefined) {
      if (session.subject === DESKTOP_BOOTSTRAP_SUBJECT && isSameMachineRequest(request)) {
        return true;
      }
      return isOfficeTrustedDeviceAdmin(session, request) && isOfficeTrustedManagementPath(request);
    }
    if (yield* isTrustedThumbprint(session.proofKeyThumbprint)) return true;
    return isOfficeTrustedDeviceAdmin(session, request) && isOfficeTrustedManagementPath(request);
  });

  const isTokenExchangeAllowedForRequest = Effect.fn(
    "OfficeAccess.isTokenExchangeAllowedForRequest",
  )(function* (
    request: HttpServerRequest.HttpServerRequest | undefined,
    proofKeyThumbprint: string | undefined,
    checkDesktopCredential: Effect.Effect<boolean> = Effect.succeed(false),
  ) {
    if (Option.isNone(officeOrigin)) return true;
    if (request === undefined) return false;
    if (!isOfficeProtectedRequest(request)) return true;
    if (proofKeyThumbprint === undefined) {
      return isSameMachineRequest(request) && (yield* checkDesktopCredential);
    }
    if (
      Option.exists(
        configuredOfficeAdminThumbprint,
        (adminThumbprint) => adminThumbprint === proofKeyThumbprint,
      )
    ) {
      return true;
    }
    return yield* isTrustedThumbprint(proofKeyThumbprint);
  });

  const requireAdmin = (
    caller: Pick<OfficeAccessSessionLike, "proofKeyThumbprint" | "subject">,
    request?: HttpServerRequest.HttpServerRequest,
  ) =>
    isOfficeTrustedDeviceAdmin(caller, request)
      ? Effect.void
      : Effect.fail(new OfficeTrustedAdminRequiredError({}));

  const listTrustedDevices = Effect.fn("OfficeAccess.listTrustedDevices")(function* (
    caller: Pick<OfficeAccessSessionLike, "proofKeyThumbprint" | "subject">,
    request?: HttpServerRequest.HttpServerRequest,
  ) {
    yield* requireAdmin(caller, request);
    return yield* readTrustedDevices().pipe(trustedDevicesLock.withPermits(1));
  });

  const addTrustedDevice = Effect.fn("OfficeAccess.addTrustedDevice")(function* (
    caller: Pick<OfficeAccessSessionLike, "proofKeyThumbprint" | "subject">,
    input: AuthAddOfficeTrustedDeviceInput,
    request?: HttpServerRequest.HttpServerRequest,
  ) {
    yield* requireAdmin(caller, request);
    const addedAt = yield* DateTime.now;
    return yield* Effect.gen(function* () {
      const existing = yield* readTrustedDevices();
      const previous = existing.find(
        (device) => device.proofKeyThumbprint === input.proofKeyThumbprint,
      );
      const label = input.label ?? previous?.label;
      const next: AuthOfficeTrustedDevice = {
        proofKeyThumbprint: input.proofKeyThumbprint,
        verificationCode: connectDeviceVerificationCode(input.proofKeyThumbprint),
        ...(label !== undefined ? { label } : {}),
        addedAt: previous?.addedAt ?? DateTime.toUtc(addedAt),
      };
      const updated = [
        next,
        ...existing.filter((device) => device.proofKeyThumbprint !== input.proofKeyThumbprint),
      ];
      yield* writeTrustedDevices(updated);
      return next;
    }).pipe(trustedDevicesLock.withPermits(1));
  });

  const removeTrustedDevice = Effect.fn("OfficeAccess.removeTrustedDevice")(function* (
    caller: Pick<OfficeAccessSessionLike, "proofKeyThumbprint" | "subject">,
    proofKeyThumbprint: string,
    request?: HttpServerRequest.HttpServerRequest,
  ) {
    yield* requireAdmin(caller, request);
    return yield* Effect.gen(function* () {
      const existing = yield* readTrustedDevices();
      const remaining = existing.filter(
        (device) => device.proofKeyThumbprint !== proofKeyThumbprint,
      );
      if (remaining.length === existing.length) return false;
      yield* writeTrustedDevices(remaining);
      return true;
    }).pipe(trustedDevicesLock.withPermits(1));
  });

  return {
    isConfiguredOfficeOrigin,
    isOfficeProtectedRequest,
    canManageOfficeTrustedDevices,
    verifyOfficeRequestCode,
    registerOfficeSession,
    claimOfficeSocket,
    closeOfficeSocket,
    isSessionAllowedForRequest,
    isTokenExchangeAllowedForRequest,
    listTrustedDevices,
    addTrustedDevice,
    removeTrustedDevice,
  };
});
