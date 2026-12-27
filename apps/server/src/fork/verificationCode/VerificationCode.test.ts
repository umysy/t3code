import {
  AuthAccessWriteScope,
  AuthRelayWriteScope,
  connectDeviceVerificationCode,
} from "@t3tools/contracts/auth";
import { DEFAULT_VERIFICATION_CODE_RECONNECT_MINUTES } from "@t3tools/contracts/fork/verificationCode";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as PairingGrantStore from "../../auth/PairingGrantStore.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as SessionStore from "../../auth/SessionStore.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as DeviceLocks from "./DeviceLocks.ts";
import * as VerificationCode from "./VerificationCode.ts";
import {
  authenticatorCode,
  bearerRequest,
  layer,
  officePc,
  openHostApp,
  pairDevice,
  phone,
  requireCodes,
  type Route,
  wrongCode,
} from "./verificationCode.testkit.ts";

const codeNow = (secret: string) =>
  Effect.map(DateTime.now, (now) => authenticatorCode(secret, now.epochMilliseconds));
/** The step after the last code, which nobody used yet. */
const nextCode = (secret: string) =>
  TestClock.adjust("1 minute").pipe(Effect.andThen(codeNow(secret)));
const refusal = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) =>
      EnvironmentAuth.isServerAuthCredentialError(error)
        ? EnvironmentAuth.serverAuthCredentialFailureReason(error)
        : error,
    ),
  );
const verificationCode = VerificationCode.VerificationCode;
const reconnectWithin = Duration.minutes(DEFAULT_VERIFICATION_CODE_RECONNECT_MINUTES);
const justBefore = (time: Duration.Duration) => Duration.subtract(time, Duration.millis(1));

it.effect("turns on only after the authenticator app proves it holds the key", () =>
  Effect.gen(function* () {
    const service = yield* verificationCode;
    const host = yield* openHostApp();
    const device = yield* pairDevice(officePc);

    const abandoned = yield* service.enroll(host);
    const enrollment = yield* service.enroll(host);
    const secret = Redacted.value(enrollment.secret);
    const right = yield* codeNow(secret);
    expect(
      yield* Effect.flip(
        service.confirm(host, { enrollmentId: enrollment.enrollmentId, code: wrongCode(right) }),
      ),
    ).toMatchObject({ reason: "wrong_code" });
    expect(
      yield* Effect.flip(
        service.confirm(host, {
          enrollmentId: abandoned.enrollmentId,
          code: yield* codeNow(Redacted.value(abandoned.secret)),
        }),
      ),
    ).toMatchObject({ reason: "enrollment_replaced" });
    expect(yield* service.settings(host)).toMatchObject({ enabled: false });
    expect((yield* device.get()).sessionId).toBe(device.session.sessionId);

    yield* service.confirm(host, { enrollmentId: enrollment.enrollmentId, code: right });
    const settings = yield* service.settings(host);
    expect(settings.enabled).toBe(true);
    expect(JSON.stringify(settings)).not.toContain(secret);
    // The code that proved the key is spent.
    expect(yield* Effect.flip(device.unlock(right))).toMatchObject({ reason: "code_already_used" });
  }).pipe(Effect.provide(layer())),
);

it.effect("lets only the host's own app see or change the settings", () =>
  Effect.gen(function* () {
    const service = yield* verificationCode;
    const { host, secret } = yield* requireCodes();
    const trusted = yield* pairDevice(phone);
    yield* service.setCodeRequired(host, trusted.id, false);
    const office = yield* pairDevice(officePc);
    const unlocked = yield* office.unlock(yield* nextCode(secret));

    const elsewhere: ReadonlyArray<Route> = [
      { peer: "100.64.0.9" },
      { peer: "100.64.0.9", host: "127.0.0.1:3773" },
      { host: "127.0.0.1:3773" },
      { peer: "127.0.0.1", host: "my-server.example.test" },
      ...["x-forwarded-for", "forwarded", "cf-ray"].map((header) => ({
        peer: "127.0.0.1",
        host: "127.0.0.1:3773",
        headers: { [header]: "100.64.0.9" },
      })),
    ];
    const callers = [
      ...elsewhere.map((route) => ({ session: host.session, request: host.requestFrom(route) })),
      { session: trusted.session, request: yield* trusted.requestWith(trusted.token) },
      {
        session: yield* office.get(unlocked.session.token),
        request: yield* office.requestWith(unlocked.session.token),
      },
      // The right place, but not the app that place opened.
      { session: trusted.session, request: host.request },
    ];
    for (const caller of callers) {
      expect(yield* service.settings(caller)).toEqual({ enabled: true, legacyOfficeMode: false });
      for (const change of [
        service.enroll(caller),
        service.confirm(caller, { enrollmentId: "any", code: "123456" }),
        service.turnOff(caller),
        service.setCodeRequired(caller, office.id, false),
        service.setReconnectMinutes(caller, 10),
        service.restore(caller, office.id),
      ]) {
        expect((yield* Effect.flip(change))._tag).toBe("VerificationCodeHostOnlyError");
      }
    }
    expect((yield* service.settings(host)).devices).toHaveLength(2);
  }).pipe(Effect.provide(layer())),
);

it.effect("lists a T3 Connect device before its first session, by the code it showed", () =>
  Effect.gen(function* () {
    const service = yield* verificationCode;
    const pairingGrants = yield* PairingGrantStore.PairingGrantStore;
    const { host } = yield* requireCodes();
    const thumbprint = "abcdefghijklmnopqrstuvwxyz0123456789-_ABCDE";
    const client = { deviceType: "desktop", label: "Office PC" } as const;
    yield* pairingGrants.trustConnectDevice(thumbprint, client);
    expect((yield* service.settings(host)).devices).toEqual([
      {
        id: DeviceLocks.deviceIdOfKey(thumbprint),
        client,
        connectCode: connectDeviceVerificationCode(thumbprint),
        linkedEnvironment: false,
        codeRequired: true,
        stopped: false,
        wrongCodes: 0,
      },
    ]);
  }).pipe(Effect.provide(layer())),
);

it.effect("keeps out every device the host did not exempt, whatever it calls itself", () =>
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const exempt = yield* pairDevice(phone);
    const pretender = yield* pairDevice(phone);
    const browser = yield* pairDevice(officePc, "cookie");
    const { host } = yield* requireCodes([exempt.id]);
    const newcomer = yield* pairDevice(phone);

    for (const device of [pretender, browser, newcomer]) {
      expect(yield* refusal(device.get())).toBe("verification_code_required");
      expect(yield* refusal(device.connect())).toBe("verification_code_required");
      const state = yield* device.state();
      expect(state).toMatchObject({ authenticated: false, verificationCode: { state: "locked" } });
      expect(state.scopes).toBeUndefined();
    }
    // Someone holding a copied token without its key learns nothing about the device.
    const copied = yield* exempt.requestWith(pretender.token, "/api/auth/session");
    expect((yield* auth.getSessionState(copied)).verificationCode).toBeUndefined();

    expect((yield* exempt.get()).sessionId).toBe(exempt.session.sessionId);
    expect((yield* exempt.connect()).sessionId).toBe(exempt.session.sessionId);
    expect((yield* exempt.state()).authenticated).toBe(true);
    expect((yield* auth.authenticateHttpRequest(host.request)).sessionId).toBe(
      host.session.sessionId,
    );
    expect(
      yield* refusal(auth.authenticateHttpRequest(host.requestFrom({ peer: "100.64.0.9" }))),
    ).toBe("verification_code_required");
  }).pipe(Effect.provide(layer())),
);

it.effect("unlocks one device for eight hours without letting it hand out access", () =>
  Effect.gen(function* () {
    const sessions = yield* SessionStore.SessionStore;
    const { secret } = yield* requireCodes();
    for (const kind of ["key", "cookie"] as const) {
      const office = yield* pairDevice(officePc, kind);
      const other = yield* pairDevice(officePc, kind);
      const unlocked = yield* office.unlock(yield* nextCode(secret));
      const token = unlocked.session.token;
      const unlockedAt = yield* DateTime.now;

      const session = yield* office.get(token);
      expect(session.scopes).toEqual(
        office.session.scopes.filter((scope) => !/^(access|relay):/.test(scope)),
      );
      expect(session.scopes).not.toContain(AuthAccessWriteScope);
      expect(session.scopes).not.toContain(AuthRelayWriteScope);
      const socket = yield* office.connect(token);
      yield* sessions.markConnected(socket.sessionId);

      // The pairing alone, which is what a copied disk holds, still opens nothing.
      if (kind === "key") {
        expect(yield* refusal(office.get())).toBe("verification_code_required");
        expect(yield* refusal(office.connect())).toBe("verification_code_required");
      }
      expect(yield* refusal(other.get())).toBe("verification_code_required");

      yield* TestClock.setTime(unlockedAt.epochMilliseconds + Duration.toMillis("8 hours") - 1);
      expect((yield* office.get(token)).sessionId).toBe(session.sessionId);
      yield* TestClock.adjust("1 millis");
      expect(yield* refusal(office.get(token))).toBe(
        kind === "key" ? "session_expired" : "verification_code_required",
      );
      yield* sessions.markDisconnected(socket.sessionId);
    }
  }).pipe(Effect.provide(layer())),
);

it.effect(
  "locks once its last connection stays closed, and shows the pairing as connected till it closes",
  () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const { secret } = yield* requireCodes();
      const office = yield* pairDevice(officePc);
      const { token } = (yield* office.unlock(yield* nextCode(secret))).session;
      yield* TestClock.adjust(justBefore(Duration.minutes(1)));
      const socket = yield* office.connect(token);
      const listed = () =>
        Effect.map(sessions.listActive(), (active) =>
          active
            .filter((session) => session.subject !== "desktop-bootstrap")
            .map(({ sessionId, connected }) => ({ sessionId, connected })),
        );

      yield* sessions.markConnected(socket.sessionId);
      yield* TestClock.adjust("1 millis");
      yield* sessions.markConnected(socket.sessionId);
      yield* sessions.markDisconnected(socket.sessionId);
      expect((yield* office.get(token)).sessionId).toBe(socket.sessionId);
      expect(yield* listed()).toEqual([{ sessionId: office.session.sessionId, connected: true }]);

      // Each drop has the whole time to come back, also after an earlier one.
      for (const _ of ["first drop", "second drop"]) {
        yield* sessions.markDisconnected(socket.sessionId);
        expect(yield* listed()).toEqual([
          { sessionId: office.session.sessionId, connected: false },
        ]);
        yield* TestClock.adjust(justBefore(reconnectWithin));
        expect((yield* office.connect(token)).sessionId).toBe(socket.sessionId);
        yield* sessions.markConnected(socket.sessionId);
        yield* TestClock.adjust(reconnectWithin);
        expect((yield* office.get(token)).sessionId).toBe(socket.sessionId);
      }

      const streamEnd = yield* Effect.forkChild(sessions.awaitInvalidation(socket.sessionId), {
        startImmediately: true,
      });
      yield* sessions.markDisconnected(socket.sessionId);
      yield* TestClock.adjust(reconnectWithin);
      yield* Fiber.join(streamEnd);
      expect(yield* refusal(office.get(token))).toBe("verification_code_required");
      expect(yield* refusal(office.connect(token))).toBe("verification_code_required");

      // The cookie of a browser outlives its tabs, so closing the last one has to lock it.
      const browser = yield* pairDevice(officePc, "cookie");
      const cookie = (yield* browser.unlock(yield* nextCode(secret))).session.token;
      const tab = yield* browser.connect(cookie);
      yield* sessions.markConnected(tab.sessionId);
      const tabEnd = yield* Effect.forkChild(sessions.awaitInvalidation(tab.sessionId), {
        startImmediately: true,
      });
      yield* sessions.markDisconnected(tab.sessionId);
      expect(yield* refusal(browser.get(cookie))).toBe("verification_code_required");
      yield* Fiber.join(tabEnd);

      // One that never connects does not stay open either.
      const idle = (yield* office.unlock(yield* nextCode(secret))).session.token;
      const idleSession = yield* office.get(idle);
      const idleEnd = yield* Effect.forkChild(sessions.awaitInvalidation(idleSession.sessionId), {
        startImmediately: true,
      });
      yield* TestClock.adjust("1 minute");
      expect(idleEnd.pollUnsafe()).toBeDefined();
      expect(yield* refusal(office.get(idle))).toBe("verification_code_required");
    }).pipe(Effect.provide(layer())),
);

it.effect("gives a dropped device the time to come back that the host chose", () =>
  Effect.gen(function* () {
    const service = yield* verificationCode;
    const sessions = yield* SessionStore.SessionStore;
    const { host, secret } = yield* requireCodes();
    const chosen = Effect.map(service.settings(host), (settings) => settings.reconnectMinutes);
    const office = yield* pairDevice(officePc);
    expect(yield* chosen).toBe(DEFAULT_VERIFICATION_CODE_RECONNECT_MINUTES);

    yield* service.setReconnectMinutes(host, 10);
    expect(yield* chosen).toBe(10);
    const { session, reconnectMinutes } = yield* office.unlock(yield* nextCode(secret));
    expect(reconnectMinutes).toBe(10);
    const { sessionId } = yield* office.connect(session.token);
    yield* sessions.markConnected(sessionId);
    yield* sessions.markDisconnected(sessionId);
    yield* TestClock.adjust(justBefore(Duration.minutes(10)));
    expect((yield* office.connect(session.token)).sessionId).toBe(sessionId);
    yield* sessions.markConnected(sessionId);

    // A shorter time also holds for a device that unlocked before.
    yield* service.setReconnectMinutes(host, 1);
    expect((yield* office.get(session.token)).sessionId).toBe(sessionId);
    yield* sessions.markDisconnected(sessionId);
    yield* TestClock.adjust("1 minute");
    expect(yield* refusal(office.get(session.token))).toBe("verification_code_required");

    // A new authenticator app changes nothing else.
    yield* requireCodes();
    expect(yield* chosen).toBe(1);
  }).pipe(Effect.provide(layer())),
);

it.effect("cuts open connections at once when the host tightens something", () =>
  Effect.gen(function* () {
    const service = yield* verificationCode;
    const sessions = yield* SessionStore.SessionStore;
    const { host, secret } = yield* requireCodes();
    const office = yield* pairDevice(officePc);
    const exempt = yield* pairDevice(phone);
    const bystander = yield* pairDevice(phone);
    yield* service.setCodeRequired(host, exempt.id, false);
    yield* service.setCodeRequired(host, bystander.id, false);
    const watch = (session: { readonly sessionId: typeof office.session.sessionId }) =>
      Effect.forkChild(sessions.awaitInvalidation(session.sessionId), { startImmediately: true });
    const bystanderEnd = yield* watch(bystander.session);

    const openOffice = Effect.gen(function* () {
      const { token } = (yield* office.unlock(yield* nextCode(secret))).session;
      const socket = yield* office.connect(token);
      yield* sessions.markConnected(socket.sessionId);
      return { token, end: yield* watch(socket) };
    });
    const tighten = [
      service.setCodeRequired(host, office.id, true),
      Effect.gen(function* () {
        const enrollment = yield* service.enroll(host);
        const code = yield* codeNow(Redacted.value(enrollment.secret));
        yield* service.confirm(host, { enrollmentId: enrollment.enrollmentId, code });
      }),
    ];
    for (const change of tighten) {
      const open = yield* openOffice;
      yield* change;
      yield* Fiber.join(open.end);
      expect(yield* refusal(office.get(open.token))).toBe("verification_code_required");
    }
    // Only the new authenticator key counts now, and the exemptions stayed.
    expect(yield* Effect.flip(office.unlock(yield* nextCode(secret)))).toMatchObject({
      reason: "wrong_code",
    });
    yield* exempt.get();

    const exemptEnd = yield* watch(exempt.session);
    yield* service.setCodeRequired(host, exempt.id, true);
    yield* Fiber.join(exemptEnd);
    expect(yield* refusal(exempt.get())).toBe("verification_code_required");
    yield* service.setCodeRequired(host, exempt.id, false);
    yield* exempt.get();
    expect(bystanderEnd.pollUnsafe()).toBeUndefined();

    yield* service.turnOff(host);
    yield* office.get();
    yield* office.connect();
    yield* Fiber.interrupt(bystanderEnd);
  }).pipe(Effect.provide(layer())),
);

it.effect("exempts the device that spends a pairing code the host made for one", () =>
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const service = yield* verificationCode;
    const { host } = yield* requireCodes();
    const usual = yield* pairDevice(officePc);
    for (const kind of ["key", "cookie"] as const) {
      const { credential } = yield* auth.issuePairingCredential();
      expect(
        (yield* Effect.flip(
          service.exemptPairing(
            { session: usual.session, request: yield* usual.requestWith(usual.token) },
            credential,
          ),
        ))._tag,
      ).toBe("VerificationCodeHostOnlyError");
      yield* service.exemptPairing(host, credential);
      const device = yield* pairDevice(phone, kind, credential);
      yield* device.get();
      // The choice belongs to that device alone, until its pairing ends.
      expect(yield* refusal((yield* pairDevice(phone, kind)).get())).toBe(
        "verification_code_required",
      );
      yield* auth.revokeClient(device.session.sessionId);
      expect((yield* Effect.exit(device.get()))._tag).toBe("Failure");
    }
  }).pipe(Effect.provide(layer())),
);

it.effect("ends what a revoked pairing unlocked, and forgets that it was exempt", () =>
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const service = yield* verificationCode;
    const sessions = yield* SessionStore.SessionStore;
    const { state } = yield* DeviceLocks.DeviceLocks;
    const { host, secret } = yield* requireCodes();
    const revocations = [
      (target: typeof host.session.sessionId) => auth.revokeClient(target),
      () => auth.revokeOtherClientSessions(host.session.sessionId),
    ];
    for (const kind of ["key", "cookie"] as const) {
      for (const revoke of revocations) {
        const office = yield* pairDevice(officePc, kind);
        const exempt = yield* pairDevice(phone, kind);
        yield* service.setCodeRequired(host, exempt.id, false);
        const { token } = (yield* office.unlock(yield* nextCode(secret))).session;
        const socket = yield* office.connect(token);
        yield* sessions.markConnected(socket.sessionId);
        const end = yield* Effect.forkChild(sessions.awaitInvalidation(socket.sessionId), {
          startImmediately: true,
        });

        yield* revoke(office.session.sessionId);
        yield* Fiber.join(end);
        expect((yield* Effect.exit(office.get(token)))._tag).toBe("Failure");
        yield* revoke(exempt.session.sessionId);
        expect((yield* state)?.exemptDevices).toEqual([]);
      }
    }
  }).pipe(Effect.provide(layer())),
);

it.effect("holds every way in to the same decision", () =>
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const service = yield* verificationCode;
    const sessions = yield* SessionStore.SessionStore;
    const { host, secret } = yield* requireCodes();
    const office = yield* pairDevice(officePc);
    const link = yield* auth.issueMcpClientSession({
      label: "T3 Code · Office",
      access: "full-access",
      peerLink: true,
      client: { deviceType: "bot" },
    });
    const linkId = DeviceLocks.deviceIdOfSession(link.sessionId);
    // Forwarded to a loopback address, a link looks local. It still is no program of this machine.
    const mcp = auth.authenticateMcpClient(bearerRequest(link.token));
    const outcome = <A, E>(entry: Effect.Effect<A, E>) =>
      entry.pipe(
        Effect.as("admitted"),
        Effect.catch(() => refusal(entry)),
      );
    const waysIn = (credential?: string) =>
      Effect.all({
        request: outcome(office.get(credential)),
        socket: outcome(office.connect(credential)),
        media: outcome(office.connect(credential, "media")),
      });
    const everyWay = (result: string) => ({ request: result, socket: result, media: result });

    expect(yield* waysIn()).toEqual(everyWay("verification_code_required"));
    expect(yield* outcome(mcp)).toBe("verification_code_required");

    yield* service.setCodeRequired(host, office.id, false);
    yield* service.setCodeRequired(host, linkId, false);
    expect(yield* waysIn()).toEqual(everyWay("admitted"));
    expect(yield* outcome(mcp)).toBe("admitted");

    yield* service.setCodeRequired(host, office.id, true);
    yield* service.setCodeRequired(host, linkId, true);
    expect(yield* waysIn()).toEqual(everyWay("verification_code_required"));
    expect(yield* outcome(mcp)).toBe("verification_code_required");

    const { token } = (yield* office.unlock(yield* nextCode(secret))).session;
    expect(yield* waysIn(token)).toEqual(everyWay("admitted"));
    const { sessionId } = yield* office.connect(token);
    yield* sessions.markConnected(sessionId);
    yield* sessions.markDisconnected(sessionId);
    expect(yield* waysIn(token)).toEqual(everyWay("admitted"));
    yield* TestClock.adjust(reconnectWithin);
    expect(yield* waysIn(token)).toEqual(everyWay("verification_code_required"));
  }).pipe(Effect.provide(layer())),
);

it.effect("limits wrong codes per device, and stops one that keeps guessing", () =>
  Effect.gen(function* () {
    const service = yield* verificationCode;
    const { host, secret } = yield* requireCodes();
    const guesser = yield* pairDevice(officePc);
    const office = yield* pairDevice(officePc);
    yield* TestClock.adjust("1 minute");
    const guess = Effect.gen(function* () {
      return yield* Effect.flip(guesser.unlock(wrongCode(yield* codeNow(secret))));
    });
    const entry = Effect.map(service.settings(host), (settings) =>
      settings.devices?.find((device) => device.id === guesser.id),
    );

    const firstAt = (yield* DateTime.now).epochMilliseconds;
    for (const triesLeft of [4, 3, 2, 1]) {
      expect(yield* guess).toMatchObject({
        reason: "wrong_code",
        lock: { state: "locked" },
        triesLeft,
      });
    }
    const until = DateTime.makeUnsafe(firstAt + Duration.toMillis("15 minutes"));
    expect(yield* guess).toMatchObject({ reason: "wrong_code", lock: { state: "paused", until } });
    expect(yield* Effect.flip(guesser.unlock(yield* codeNow(secret)))).toMatchObject({
      reason: "blocked",
      lock: { state: "paused", until },
    });
    expect((yield* guesser.state()).verificationCode).toEqual({ state: "paused", until });
    // Nobody can lock someone else out by guessing, and one code never works twice.
    const shared = yield* codeNow(secret);
    expect((yield* office.unlock(shared)).wrongCodes).toBe(0);
    yield* TestClock.setTime(until.epochMilliseconds);
    expect((yield* guesser.unlock(yield* codeNow(secret))).wrongCodes).toBe(5);

    // Unlocking clears the pause, never the count towards stopping.
    for (let wrong = 5; wrong < 50; wrong += 5) {
      for (let index = 0; index < 5; index += 1) yield* guess;
      yield* TestClock.adjust("15 minutes");
    }
    expect(yield* entry).toMatchObject({ stopped: true, wrongCodes: 50 });
    for (let month = 0; month < 3; month += 1) {
      yield* TestClock.adjust("20 days");
      yield* guesser.renew;
    }
    expect(yield* Effect.flip(guesser.unlock(yield* codeNow(secret)))).toMatchObject({
      reason: "blocked",
      lock: { state: "stopped" },
    });

    yield* service.restore(host, guesser.id);
    expect(yield* refusal(guesser.get())).toBe("verification_code_required");
    expect((yield* guesser.state()).verificationCode).toEqual({ state: "locked" });
    yield* guesser.unlock(yield* codeNow(secret));
  }).pipe(Effect.provide(layer())),
);

it.effect("lets no new T3 Connect device try codes before the host approves it", () =>
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const signIn = Effect.fnUntraced(function* (proofKeyThumbprint: string) {
      const { credential } = yield* auth.issueConnectCredential({
        proofKeyThumbprint,
        requireApproval: false,
      });
      return yield* auth.exchangeBootstrapCredentialForAccessToken(credential, undefined, phone, {
        proofKeyThumbprint,
      });
    });
    yield* signIn("known-device");
    yield* requireCodes();

    // Each new key starts with a fresh count, so an account could otherwise guess without end.
    expect(yield* Effect.flip(signIn("new-device"))).toMatchObject({
      _tag: "ServerAuthConnectApprovalPendingError",
    });
    yield* signIn("known-device");
    // What makes the apps show the waiting device.
    const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
    expect(settings.requireConnectDeviceApproval).toBe(true);
  }).pipe(Effect.provide(layer())),
);

it.effect("forgets wrong codes after 30 days", () =>
  Effect.gen(function* () {
    const { secret } = yield* requireCodes();
    const office = yield* pairDevice(officePc);
    yield* TestClock.adjust("1 minute");
    for (let index = 0; index < 60; index += 1) {
      const wrong = yield* Effect.flip(office.unlock(wrongCode(yield* codeNow(secret))));
      expect(wrong).toMatchObject({ lock: { state: "locked" } });
      yield* TestClock.adjust("15 hours");
    }
    // 47 are younger than 30 days; the 48th is exactly that old.
    expect((yield* office.unlock(yield* codeNow(secret))).wrongCodes).toBe(47);
  }).pipe(Effect.provide(layer())),
);

it.effect("accepts each code once, also from a phone clock one step ahead", () =>
  Effect.gen(function* () {
    const { secret } = yield* requireCodes();
    const office = yield* pairDevice(officePc);
    const other = yield* pairDevice(officePc);
    yield* TestClock.adjust("1 minute");
    const now = (yield* DateTime.now).epochMilliseconds;
    const ahead = authenticatorCode(secret, now + 30_000);
    yield* office.unlock(ahead);
    for (const device of [office, other]) {
      expect(yield* Effect.flip(device.unlock(ahead))).toMatchObject({
        reason: "code_already_used",
        triesLeft: 5,
      });
    }
    yield* TestClock.adjust("30 seconds");
    expect(yield* Effect.flip(other.unlock(ahead))).toMatchObject({ reason: "code_already_used" });
  }).pipe(Effect.provide(layer())),
);

it.effect("accepts codes only from a paired device that needs one", () =>
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const exempt = yield* pairDevice(phone);
    const { secret } = yield* requireCodes([exempt.id]);
    const office = yield* pairDevice(officePc);
    const code = yield* nextCode(secret);
    expect(yield* Effect.flip(exempt.unlock(code))).toMatchObject({ reason: "not_required" });

    const unpaired = yield* Effect.flip(
      auth.authenticatePairedClient(yield* exempt.requestWith("not-a-credential")),
    );
    expect(unpaired._tag).toBe("ServerAuthInvalidCredentialError");

    const unlocked = yield* office.unlock(code);
    const request = yield* office.requestWith(unlocked.session.token);
    // Being unlocked is no credential for unlocking again.
    expect(
      yield* (yield* verificationCode)
        .unlock(
          { session: yield* auth.authenticatePairedClient(request), request },
          officePc,
          yield* nextCode(secret),
        )
        .pipe(Effect.flip),
    ).toMatchObject({ reason: "not_required" });
  }).pipe(Effect.provide(layer())),
);

it.effect("remembers everything but unlocked devices across a restart", () =>
  Effect.gen(function* () {
    const service = yield* verificationCode;
    const { host, secret } = yield* requireCodes();
    const office = yield* pairDevice(officePc);
    const exempt = yield* pairDevice(phone);
    yield* service.setCodeRequired(host, exempt.id, false);
    const code = yield* nextCode(secret);
    yield* Effect.flip(office.unlock(wrongCode(code)));
    const unlocked = (yield* office.unlock(code)).session;

    const restarted = yield* DeviceLocks.DeviceLocks.pipe(
      Effect.provide(DeviceLocks.layer, { local: true }),
    );
    const caller = (session: SessionStore.IssuedSession, subject: string) => ({
      sessionId: session.sessionId,
      subject,
      proofKeyThumbprint: session.proofKeyThumbprint,
    });
    expect(yield* restarted.lockOf(caller(unlocked, DeviceLocks.UNLOCKED_SUBJECT))).toEqual({
      state: "locked",
    });
    const state = yield* restarted.state;
    expect(state?.exemptDevices).toEqual([exempt.id]);
    expect(state?.tries[office.id]?.wrongAt).toHaveLength(1);
    expect(
      yield* restarted
        .unlock(
          { ...caller(unlocked, office.session.subject), sessionId: office.session.sessionId },
          code,
          Effect.succeed(unlocked),
        )
        .pipe(Effect.flip),
    ).toMatchObject({ reason: "code_already_used" });
  }).pipe(Effect.provide(layer())),
);

it.effect("keeps everyone but the host out while its settings are unreadable", () =>
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    yield* secrets.set("verification-code.json", new Uint8Array());
    const device = yield* pairDevice(phone);
    const host = yield* openHostApp();
    expect((yield* Effect.flip(device.get()))._tag).toBe("ServerAuthVerificationCodeError");
    yield* auth.authenticateHttpRequest(host.request);
    yield* (yield* verificationCode).turnOff(host);
    yield* device.get();
  }).pipe(Effect.provide(layer())),
);

it.effect("says when the machine still has the old office mode variables", () =>
  Effect.gen(function* () {
    const host = yield* openHostApp();
    expect(yield* (yield* verificationCode).settings(host)).toMatchObject({
      enabled: false,
      legacyOfficeMode: true,
    });
  }).pipe(Effect.provide(layer({ T3CODE_OFFICE_ORIGIN: "https://office.example.test" }))),
);
