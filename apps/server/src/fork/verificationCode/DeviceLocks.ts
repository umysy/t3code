import { AuthSessionId, PositiveInt } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_VERIFICATION_CODE_RECONNECT_MINUTES,
  VerificationCodeDeviceId,
  VerificationCodeRefusedError,
} from "@t3tools/contracts/fork/verificationCode";
import { type VerificationCodeLock } from "@t3tools/contracts/fork/verificationCodeLock";
import { type ServerAuthSessionMethod } from "@t3tools/contracts/auth";
import { isWindowsRenameLock } from "@t3tools/shared/atomicWrite";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as PlatformError from "effect/PlatformError";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { DESKTOP_BOOTSTRAP_SUBJECT } from "../../auth/PairingGrantStore.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import { isLoopbackPeerRequest } from "../../auth/utils.ts";
import { requestUrl } from "../../requestUrl.ts";
import { decodeTotpKey, matchingTotpSteps } from "./totp.ts";

/** What the `t3` command signs in as. */
const CLI_SUBJECT = "cli";
/** `t3 thread` signs in as an MCP client, as other agents on this machine do. */
export const MCP_CLIENT_SUBJECT = "mcp-client";
/** The session a right code opens. Its token works only while this process holds it unlocked. */
export const UNLOCKED_SUBJECT = "unlocked-device";
export const UNLOCK_TTL = Duration.hours(8);

/** Whether only this machine's own app or command can hold such a session. */
export const isHostSubject = (subject: string) =>
  subject === DESKTOP_BOOTSTRAP_SUBJECT || subject === CLI_SUBJECT;

const STATE_SECRET_NAME = "verification-code.json";
/** Six digits are only hard to guess while tries are few: a handful at once, and few in a month. */
const SHORT_WINDOW_MS = Duration.toMillis(Duration.minutes(15));
const SHORT_WINDOW_TRIES = 5;
const LONG_WINDOW_MS = Duration.toMillis(Duration.days(30));
const LONG_WINDOW_TRIES = 50;
/** An unlocked device that never opens a connection locks again. */
const CONNECT_WITHIN_MS = Duration.toMillis(Duration.minutes(1));

const StoredTries = Schema.Struct({
  /** When each wrong code of the last 30 days was entered. */
  wrongAt: Schema.Array(Schema.Number),
  unlockedAt: Schema.optionalKey(Schema.Number),
  stopped: Schema.optionalKey(Schema.Literal(true)),
});
type StoredTries = typeof StoredTries.Type;

/** Stored only while codes are required, so a missing secret means the feature is off. */
const StoredState = Schema.Struct({
  key: Schema.String,
  /** No code of this step or an earlier one is accepted again, also after a restart. */
  lastAcceptedStep: Schema.Number,
  exemptDevices: Schema.Array(VerificationCodeDeviceId),
  /** Absent until the host chooses one. */
  reconnectMinutes: Schema.optionalKey(PositiveInt),
  tries: Schema.Record(VerificationCodeDeviceId, StoredTries),
});
export type DeviceLocksState = typeof StoredState.Type;
const StoredStateJson = Schema.fromJsonString(StoredState);
const decodeState = Schema.decodeUnknownEffect(StoredStateJson);
const encodeState = Schema.encodeEffect(StoredStateJson);

export class DeviceLocksStorageError extends Schema.TaggedError<DeviceLocksStorageError>()(
  "DeviceLocksStorageError",
  { operation: Schema.Literals(["read", "write"]), cause: Schema.Defect() },
) {
  override get message(): string {
    return `Failed to ${this.operation} the verification code settings.`;
  }
}

/** A session whose credential, and proof when it has a key, was already verified. */
export interface PairedCaller {
  readonly sessionId: AuthSessionId;
  readonly subject: string;
  readonly proofKeyThumbprint: string | undefined;
  /** A linked environment. One that seems to run on this machine may be reached through it. */
  readonly peerLink?: boolean;
}

/** An outside agent or a linked environment, neither of which has a key. */
export const mcpClientCaller = (sessionId: string): PairedCaller => ({
  sessionId: AuthSessionId.make(sessionId),
  subject: MCP_CLIENT_SUBJECT,
  proofKeyThumbprint: undefined,
});

export const deviceIdOfKey = (proofKeyThumbprint: string) =>
  VerificationCodeDeviceId.make(`key:${proofKeyThumbprint}`);

export const deviceIdOfSession = (sessionId: AuthSessionId) =>
  VerificationCodeDeviceId.make(`session:${sessionId}`);
export const deviceIdOf = (caller: Omit<PairedCaller, "subject">) =>
  caller.proofKeyThumbprint === undefined
    ? deviceIdOfSession(caller.sessionId)
    : deviceIdOfKey(caller.proofKeyThumbprint);

/** Only a safeguard: both lists live in memory until the server stops, and nobody has this many. */
const MAX_SAME_MACHINE_CLIENTS = 1_000;
const MAX_EXEMPT_PAIRINGS = 100;

const NO_TRIES: StoredTries = { wrongAt: [] };
const triesOf = (state: DeviceLocksState, device: VerificationCodeDeviceId): StoredTries =>
  state.tries[device] ?? NO_TRIES;

export const reconnectMinutesOf = (state: DeviceLocksState | undefined) =>
  state?.reconnectMinutes ?? DEFAULT_VERIFICATION_CODE_RECONNECT_MINUTES;

export const wrongCodesOf = (tries: StoredTries, nowMs: number) =>
  tries.wrongAt.filter((at) => at > nowMs - LONG_WINDOW_MS);

const recentWrongCodes = (tries: StoredTries, nowMs: number) =>
  tries.wrongAt.filter(
    (at) => at > nowMs - SHORT_WINDOW_MS && at > (tries.unlockedAt ?? Number.NEGATIVE_INFINITY),
  );

const lockFrom = (tries: StoredTries, nowMs: number): VerificationCodeLock => {
  if (tries.stopped) return { state: "stopped" };
  const recent = recentWrongCodes(tries, nowMs);
  return recent.length < SHORT_WINDOW_TRIES
    ? { state: "locked" }
    : {
        state: "paused",
        until: DateTime.makeUnsafe(recent[recent.length - SHORT_WINDOW_TRIES]! + SHORT_WINDOW_MS),
      };
};

/** Sent from this machine, by the address it dialed and the address it came from. */
const isSameMachineRequest = (request: HttpServerRequest.HttpServerRequest) =>
  isLoopbackPeerRequest(request) &&
  Option.exists(requestUrl(request), (url) =>
    isLocalLoopbackHost(url.hostname.toLowerCase().replace(/\.+$/, "")),
  );

/** Decides which paired devices may use this environment, and which must enter a code first. */
export class DeviceLocks extends Context.Service<
  DeviceLocks,
  {
    /** This environment's own desktop app, the only client that may change these settings. */
    readonly isHostApp: (
      caller: PairedCaller,
      request: HttpServerRequest.HttpServerRequest,
    ) => boolean;
    /** What keeps this caller out now, or undefined when it may proceed. */
    readonly lockOf: (
      caller: PairedCaller,
      request?: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<VerificationCodeLock | undefined, DeviceLocksStorageError>;
    /** Completes once an admitted caller is no longer admitted, so its open streams can end. */
    readonly awaitLock: (caller: PairedCaller) => Effect.Effect<void>;
    /** Undefined while no codes are required. */
    readonly state: Effect.Effect<DeviceLocksState | undefined, DeviceLocksStorageError>;
    /** Requires codes from now on, made with `key`. Every unlocked device locks. */
    readonly turnOn: (input: {
      readonly key: string;
      readonly acceptedStep: number;
      /** Omit to keep the devices that are exempt already. */
      readonly exemptDevices?: ReadonlyArray<VerificationCodeDeviceId>;
    }) => Effect.Effect<void, DeviceLocksStorageError>;
    readonly turnOff: Effect.Effect<void, DeviceLocksStorageError>;
    readonly setCodeRequired: (
      device: VerificationCodeDeviceId,
      required: boolean,
    ) => Effect.Effect<void, DeviceLocksStorageError>;
    /** Counts from the next drop, also for devices that are unlocked already. */
    readonly setReconnectMinutes: (minutes: number) => Effect.Effect<void, DeviceLocksStorageError>;
    /** Lets a stopped device enter codes again. It stays locked until it enters a right one. */
    readonly restore: (
      device: VerificationCodeDeviceId,
    ) => Effect.Effect<void, DeviceLocksStorageError>;
    /** Makes the device that will spend this pairing code exempt. A restart forgets it. */
    readonly exemptPairing: (pairingCode: string) => Effect.Effect<void>;
    /** Tells which session a pairing code was spent on. */
    readonly paired: (
      pairingCode: string,
      session: {
        readonly sessionId: AuthSessionId;
        readonly proofKeyThumbprint?: string | undefined;
      },
    ) => Effect.Effect<void>;
    /**
     * Forgets that devices were exempt and locks what they unlocked, as their pairing is gone.
     * Their wrong codes stay counted.
     */
    readonly unpaired: (
      isUnpaired: (device: VerificationCodeDeviceId) => boolean,
    ) => Effect.Effect<void, DeviceLocksStorageError>;
    /**
     * Spends a code on this device. A right one admits the session `issue` returns until the
     * device locks, and says how many wrong ones came since it was last unlocked and how long
     * the session outlives its last connection.
     */
    readonly unlock: <A extends UnlockedSession, E, R>(
      caller: PairedCaller,
      code: string,
      issue: Effect.Effect<A, E, R>,
    ) => Effect.Effect<
      { readonly session: A; readonly wrongCodes: number; readonly reconnectMinutes: number },
      VerificationCodeRefusedError | DeviceLocksStorageError | E,
      R
    >;
    /** Counts a connection of this session. Returns the paired session it stands for. */
    readonly connected: (sessionId: AuthSessionId) => Effect.Effect<AuthSessionId>;
    /**
     * Undoes one `connected`. An unlocked app locks once its last connection stays closed, and a
     * browser as soon as it closes.
     */
    readonly disconnected: (sessionId: AuthSessionId) => Effect.Effect<AuthSessionId>;
  }
>()("t3/fork/verificationCode/DeviceLocks") {}

/** Virus scanners hold a file open for a moment after it is written. */
const WHILE_WINDOWS_HOLDS_FILE = {
  times: 20,
  schedule: Schedule.spaced("100 millis"),
  while: (error: ServerSecretStore.SecretStoreError) =>
    "cause" in error && isPlatformError(error.cause) && isWindowsRenameLock(error.cause),
};
const isPlatformError = (value: unknown): value is PlatformError.PlatformError =>
  Predicate.isTagged(value, "PlatformError");

interface UnlockedSession {
  readonly sessionId: AuthSessionId;
  readonly method: ServerAuthSessionMethod;
  readonly expiresAt: DateTime.DateTime;
}

interface Unlocked {
  readonly device: VerificationCodeDeviceId;
  readonly pairedSessionId: AuthSessionId;
  /** An app forgets its session with its window. The cookie of a browser outlives the last tab. */
  readonly mayReconnect: boolean;
  readonly expiresAt: number;
  readonly connectBy: number;
}

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const changes = yield* SubscriptionRef.make(0);
  const stateLock = yield* Semaphore.make(1);
  const unlocked = new Map<AuthSessionId, Unlocked>();
  const connections = new Map<AuthSessionId, { readonly paired: AuthSessionId; count: number }>();
  const awaitingReconnect = yield* FiberMap.make<AuthSessionId>();
  // Streams outlive the request that proved where they came from.
  const sameMachineClients = new Set<AuthSessionId>();
  const exemptPairings = new Set<string>();
  let cached: { readonly state: DeviceLocksState | undefined } | undefined;

  const announce = SubscriptionRef.update(changes, (count) => count + 1);

  const read = Effect.fn("DeviceLocks.read")(
    function* () {
      if (cached) return cached.state;
      const stored = yield* secrets.get(STATE_SECRET_NAME);
      const state = Option.isNone(stored)
        ? undefined
        : yield* decodeState(new TextDecoder().decode(stored.value));
      cached = { state };
      return state;
    },
    Effect.mapError((cause) => new DeviceLocksStorageError({ operation: "read", cause })),
  );

  // Untraced: every authenticated request reads it, and only the first read does I/O.
  const state = Effect.suspend(() =>
    cached ? Effect.succeed(cached.state) : read().pipe(stateLock.withPermits(1)),
  );

  const write = Effect.fn("DeviceLocks.write")(
    function* (next: DeviceLocksState) {
      const encoded = yield* encodeState(next);
      yield* secrets
        .set(STATE_SECRET_NAME, new TextEncoder().encode(encoded))
        .pipe(Effect.retry(WHILE_WINDOWS_HOLDS_FILE));
      cached = { state: next };
    },
    Effect.mapError((cause) => new DeviceLocksStorageError({ operation: "write", cause })),
  );

  const lockWhere = (matches: (entry: Unlocked, sessionId: AuthSessionId) => boolean) => {
    for (const [sessionId, entry] of unlocked) {
      if (matches(entry, sessionId)) unlocked.delete(sessionId);
    }
  };

  /** Changes the stored state while codes are required; does nothing otherwise. */
  const change = (
    f: (current: DeviceLocksState) => DeviceLocksState,
    afterwards: Effect.Effect<void> = Effect.void,
  ) =>
    read().pipe(
      Effect.flatMap((current) => (current ? write(f(current)) : Effect.void)),
      Effect.andThen(afterwards),
      Effect.andThen(announce),
      stateLock.withPermits(1),
      Effect.uninterruptible,
    );

  const isHostApp: DeviceLocks["Service"]["isHostApp"] = (caller, request) =>
    caller.subject === DESKTOP_BOOTSTRAP_SUBJECT && isSameMachineRequest(request);

  const isOnThisMachine = (
    caller: PairedCaller,
    request: HttpServerRequest.HttpServerRequest | undefined,
  ) => {
    const mcpClient = caller.subject === MCP_CLIENT_SUBJECT && caller.peerLink !== true;
    if (!mcpClient && !isHostSubject(caller.subject)) return false;
    if (request === undefined) return !mcpClient || sameMachineClients.has(caller.sessionId);
    if (!isSameMachineRequest(request)) return false;
    if (mcpClient && !sameMachineClients.has(caller.sessionId)) {
      const [oldest] = sameMachineClients;
      if (oldest !== undefined && sameMachineClients.size >= MAX_SAME_MACHINE_CLIENTS) {
        sameMachineClients.delete(oldest);
      }
      sameMachineClients.add(caller.sessionId);
    }
    return true;
  };

  // Untraced: it runs inside the span of every authenticated request.
  const lockOf: DeviceLocks["Service"]["lockOf"] = Effect.fnUntraced(function* (caller, request) {
    if (caller.subject === UNLOCKED_SUBJECT) {
      const now = (yield* DateTime.now).epochMilliseconds;
      const entry = unlocked.get(caller.sessionId);
      const open =
        entry !== undefined &&
        now < entry.expiresAt &&
        (connections.has(caller.sessionId) || now < entry.connectBy);
      return open ? undefined : { state: "locked" as const };
    }
    if (isOnThisMachine(caller, request)) return undefined;
    const current = yield* state;
    if (current === undefined) return undefined;
    const device = deviceIdOf(caller);
    if (current.exemptDevices.includes(device)) return undefined;
    return lockFrom(triesOf(current, device), (yield* DateTime.now).epochMilliseconds);
  });

  const awaitLock: DeviceLocks["Service"]["awaitLock"] = (caller) => {
    const locked = SubscriptionRef.changes(changes).pipe(
      Stream.mapEffect(() => lockOf(caller).pipe(Effect.orElseSucceed(() => "unknown" as const))),
      Stream.filter((lock) => lock !== undefined),
      Stream.runHead,
      Effect.asVoid,
    );
    const entry = unlocked.get(caller.sessionId);
    if (entry === undefined) return locked;
    return DateTime.now.pipe(
      Effect.flatMap((now) =>
        Effect.raceFirst(
          locked,
          Effect.sleep(Duration.millis(Math.max(0, entry.expiresAt - now.epochMilliseconds))),
        ),
      ),
    );
  };

  const turnOn: DeviceLocks["Service"]["turnOn"] = Effect.fn("DeviceLocks.turnOn")(
    function* (input) {
      // Settings that cannot be read are replaced: this is how the host recovers from them.
      const current = yield* read().pipe(Effect.orElseSucceed(() => undefined));
      yield* write({
        ...current,
        key: input.key,
        lastAcceptedStep: input.acceptedStep,
        exemptDevices: [...new Set(input.exemptDevices ?? current?.exemptDevices ?? [])],
        tries: current?.tries ?? {},
      });
      lockWhere(() => true);
      yield* announce;
    },
    stateLock.withPermits(1),
    Effect.uninterruptible,
  );

  const turnOff = Effect.gen(function* () {
    yield* secrets.remove(STATE_SECRET_NAME).pipe(
      Effect.retry(WHILE_WINDOWS_HOLDS_FILE),
      Effect.mapError((cause) => new DeviceLocksStorageError({ operation: "write", cause })),
    );
    cached = { state: undefined };
    lockWhere(() => true);
    yield* announce;
  }).pipe(stateLock.withPermits(1), Effect.uninterruptible, Effect.withSpan("DeviceLocks.turnOff"));

  const setCodeRequired: DeviceLocks["Service"]["setCodeRequired"] = Effect.fn(
    "DeviceLocks.setCodeRequired",
  )(function* (device, required) {
    yield* change(
      (current) => ({
        ...current,
        exemptDevices: [
          ...current.exemptDevices.filter((exempt) => exempt !== device),
          ...(required ? [] : [device]),
        ],
      }),
      Effect.sync(() => {
        if (required) lockWhere((entry) => entry.device === device);
      }),
    );
  });

  const setReconnectMinutes: DeviceLocks["Service"]["setReconnectMinutes"] = Effect.fn(
    "DeviceLocks.setReconnectMinutes",
  )(function* (minutes) {
    yield* change((current) => ({ ...current, reconnectMinutes: minutes }));
  });

  const restore: DeviceLocks["Service"]["restore"] = Effect.fn("DeviceLocks.restore")(
    function* (device) {
      yield* change((current) => ({
        ...current,
        tries: { ...current.tries, [device]: NO_TRIES },
      }));
    },
  );

  const exemptPairing: DeviceLocks["Service"]["exemptPairing"] = (pairingCode) =>
    Effect.sync(() => {
      const [oldest] = exemptPairings;
      if (oldest !== undefined && exemptPairings.size >= MAX_EXEMPT_PAIRINGS) {
        exemptPairings.delete(oldest);
      }
      exemptPairings.add(pairingCode);
    });

  const paired: DeviceLocks["Service"]["paired"] = (pairingCode, session) =>
    Effect.suspend(() =>
      exemptPairings.delete(pairingCode)
        ? setCodeRequired(
            deviceIdOf({ ...session, proofKeyThumbprint: session.proofKeyThumbprint }),
            false,
          ).pipe(
            // The code is spent, so the device stays paired. The host can still exempt it.
            Effect.catch((cause) =>
              Effect.logError("Could not exempt a newly paired device.", { cause }),
            ),
          )
        : Effect.void,
    );

  const unpaired: DeviceLocks["Service"]["unpaired"] = Effect.fn("DeviceLocks.unpaired")(
    function* (isUnpaired) {
      lockWhere((entry) => isUnpaired(entry.device));
      yield* announce;
      // Settings that cannot be read exempt nobody, and must not keep a pairing from ending.
      const current = yield* read().pipe(Effect.orElseSucceed(() => undefined));
      if (!current?.exemptDevices.some(isUnpaired)) return;
      yield* write({
        ...current,
        exemptDevices: current.exemptDevices.filter((device) => !isUnpaired(device)),
      });
      yield* announce;
    },
    stateLock.withPermits(1),
    Effect.uninterruptible,
  );

  /** Records one try. Succeeds with the wrong codes since the last unlock when the code is right. */
  const spendCode = Effect.fnUntraced(function* (device: VerificationCodeDeviceId, code: string) {
    const current = yield* read();
    const key = current && decodeTotpKey(current.key);
    if (current === undefined || key === undefined || current.exemptDevices.includes(device)) {
      return yield* new VerificationCodeRefusedError({
        reason: "not_required",
        lock: { state: "locked" },
        triesLeft: 0,
      });
    }
    const now = (yield* DateTime.now).epochMilliseconds;
    const tries = triesOf(current, device);
    const lock = lockFrom(tries, now);
    if (lock.state !== "locked") {
      return yield* new VerificationCodeRefusedError({ reason: "blocked", lock, triesLeft: 0 });
    }
    const triesLeft = SHORT_WINDOW_TRIES - recentWrongCodes(tries, now).length;
    const steps = matchingTotpSteps(key, code, now);
    const step = steps.findLast((candidate) => candidate > current.lastAcceptedStep);
    if (step === undefined && steps.length > 0) {
      return yield* new VerificationCodeRefusedError({
        reason: "code_already_used",
        lock,
        triesLeft,
      });
    }
    const wrongAt = wrongCodesOf(tries, now);
    if (step === undefined) {
      const next: StoredTries = {
        ...tries,
        wrongAt: [...wrongAt, now],
        ...(wrongAt.length + 1 >= LONG_WINDOW_TRIES ? { stopped: true as const } : {}),
      };
      yield* write({ ...current, tries: { ...current.tries, [device]: next } });
      const nextLock = lockFrom(next, now);
      return yield* new VerificationCodeRefusedError({
        reason: "wrong_code",
        lock: nextLock,
        triesLeft: nextLock.state === "locked" ? triesLeft - 1 : 0,
      });
    }
    yield* write({
      ...current,
      lastAcceptedStep: step,
      tries: { ...current.tries, [device]: { ...tries, wrongAt, unlockedAt: now } },
    });
    const since = tries.unlockedAt ?? Number.NEGATIVE_INFINITY;
    return wrongAt.filter((at) => at > since).length;
  });

  const waitForConnection = (sessionId: AuthSessionId, entry: Unlocked) => {
    unlocked.set(sessionId, entry);
    return FiberMap.run(
      awaitingReconnect,
      sessionId,
      Effect.gen(function* () {
        const now = (yield* DateTime.now).epochMilliseconds;
        yield* Effect.sleep(Duration.millis(Math.max(0, entry.connectBy - now)));
        if (unlocked.get(sessionId) !== entry || connections.has(sessionId)) return;
        unlocked.delete(sessionId);
        yield* announce;
      }),
    );
  };

  // One at a time, so parallel tries cannot pass the limit and a new key locks every session
  // an old code opened.
  const unlock: DeviceLocks["Service"]["unlock"] = Effect.fn("DeviceLocks.unlock")(
    function* (caller, code, issue) {
      const device = deviceIdOf(caller);
      const wrongCodes = yield* spendCode(device, code);
      const session = yield* issue;
      const now = (yield* DateTime.now).epochMilliseconds;
      lockWhere((entry) => entry.expiresAt <= now);
      yield* waitForConnection(session.sessionId, {
        device,
        pairedSessionId: caller.sessionId,
        mayReconnect: session.method !== "browser-session-cookie",
        expiresAt: session.expiresAt.epochMilliseconds,
        connectBy: now + CONNECT_WITHIN_MS,
      });
      return { session, wrongCodes, reconnectMinutes: reconnectMinutesOf(cached?.state) };
    },
    stateLock.withPermits(1),
    Effect.uninterruptible,
  );

  const connected: DeviceLocks["Service"]["connected"] = (sessionId) =>
    Effect.sync(() => {
      const connection = connections.get(sessionId) ?? {
        paired: unlocked.get(sessionId)?.pairedSessionId ?? sessionId,
        count: 0,
      };
      connection.count += 1;
      connections.set(sessionId, connection);
      return connection.paired;
    });

  const disconnected: DeviceLocks["Service"]["disconnected"] = Effect.fnUntraced(
    function* (sessionId) {
      const now = (yield* DateTime.now).epochMilliseconds;
      const connection = connections.get(sessionId);
      if (connection === undefined) return sessionId;
      connection.count -= 1;
      if (connection.count > 0) return connection.paired;
      connections.delete(sessionId);
      const entry = unlocked.get(sessionId);
      if (entry === undefined) return connection.paired;
      if (!entry.mayReconnect) {
        unlocked.delete(sessionId);
        yield* announce;
        return connection.paired;
      }
      const reconnectWithin = Duration.minutes(reconnectMinutesOf(cached?.state));
      yield* waitForConnection(sessionId, {
        ...entry,
        connectBy: now + Duration.toMillis(reconnectWithin),
      });
      return connection.paired;
    },
  );

  return DeviceLocks.of({
    isHostApp,
    lockOf,
    awaitLock,
    state,
    turnOn,
    turnOff,
    setCodeRequired,
    setReconnectMinutes,
    restore,
    exemptPairing,
    paired,
    unpaired,
    unlock,
    connected,
    disconnected,
  });
});

export const layer = Layer.effect(DeviceLocks, make);
