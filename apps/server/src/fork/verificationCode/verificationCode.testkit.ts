// oxlint-disable-next-line effecttsgo/node-builtin-import -- An authenticator app of our own, apart from the code under test.
import * as NodeCrypto from "node:crypto";
import * as TestCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { AuthClientMetadata, AuthWebSocketTicketUse } from "@t3tools/contracts/auth";
import type { VerificationCodeDeviceId } from "@t3tools/contracts/fork/verificationCode";
import { currentDesktopBootstrapToken } from "@t3tools/shared/desktopBootstrapToken";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import { makeDpopKey } from "../../auth/dpop.testkit.ts";
import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as SessionStore from "../../auth/SessionStore.ts";
import { unlockedCookieName } from "../../auth/utils.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as VerificationCode from "./VerificationCode.ts";

const DESKTOP_BOOTSTRAP_SECRET = "desktop-secret";
const HOST = "my-server.example.test";

/** What an authenticator app shows for this key. */
export const authenticatorCode = (secret: string, nowMs: number) => {
  const bits = [...secret]
    .map((c) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(c).toString(2).padStart(5, "0"))
    .join("");
  const key = Buffer.from(bits.match(/.{8}/g)!.map((byte) => Number.parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeUInt32BE(Math.floor(nowMs / 30_000), 4);
  const mac = NodeCrypto.createHmac("sha1", key).update(counter).digest();
  const offset = mac[19]! % 16;
  return String((mac.readUInt32BE(offset) % 2 ** 31) % 1_000_000).padStart(6, "0");
};

/** Never a right code: `authenticatorCode` returns it for no step the tests reach. */
export const wrongCode = (right: string) => (right === "000000" ? "000001" : "000000");

// Files would need the real clock: Windows can refuse to replace one for a moment.
const layerSecrets = Layer.sync(ServerSecretStore.ServerSecretStore, () => {
  const secrets = new Map<string, Uint8Array>();
  const set = (name: string, value: Uint8Array) => Effect.sync(() => void secrets.set(name, value));
  return ServerSecretStore.ServerSecretStore.of({
    get: (name) => Effect.sync(() => Option.fromNullishOr(secrets.get(name))),
    set,
    create: set,
    getOrCreateRandom: (name, bytes) =>
      Effect.sync(() => {
        const secret = secrets.get(name) ?? NodeCrypto.randomBytes(bytes);
        secrets.set(name, secret);
        return secret;
      }),
    remove: (name) => Effect.sync(() => void secrets.delete(name)),
  });
});

export const layer = (env: Record<string, string> = {}) => {
  const layerPlatform = Layer.mergeAll(NodeServices.layer, TestCrypto.layer);
  const layerConfig = Layer.effect(
    ServerConfig.ServerConfig,
    Effect.map(ServerConfig.ServerConfig, (config) => ({
      ...config,
      mode: "desktop" as const,
      desktopBootstrapSecret: DESKTOP_BOOTSTRAP_SECRET,
    })),
  ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-verification-code-" })));
  return VerificationCode.layer.pipe(
    Layer.provideMerge(EnvironmentAuth.layer),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provideMerge(layerSecrets),
    Layer.provide(ServerEnvironment.layerIdentity),
    Layer.provideMerge(layerConfig),
    Layer.provideMerge(layerPlatform),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
  );
};

export interface Route {
  readonly peer?: string;
  readonly host?: string;
  readonly headers?: Record<string, string>;
}
const LOCAL: Route = { peer: "127.0.0.1", host: "127.0.0.1:3773" };
const REMOTE: Route = { peer: "100.64.0.9", host: HOST };

interface RequestInput {
  readonly path: string;
  readonly route: Route;
  readonly headers?: Record<string, string>;
  readonly cookies?: Record<string, string>;
}
const makeRequest = ({ path, route, headers, cookies }: RequestInput) =>
  ({
    method: "GET",
    protocol: "http",
    url: path,
    cookies: cookies ?? {},
    source: { socket: { remoteAddress: route.peer } },
    headers: { host: route.host ?? HOST, ...route.headers, ...headers },
  }) as unknown as HttpServerRequest.HttpServerRequest;

/** From this machine, as far as the server can tell. */
export const bearerRequest = (token: string) =>
  makeRequest({ path: "/mcp", route: LOCAL, headers: { authorization: `Bearer ${token}` } });

export const phone: AuthClientMetadata = { deviceType: "mobile", os: "iOS" };
export const officePc: AuthClientMetadata = { deviceType: "desktop", os: "Windows" };

/** The app the user opens on the environment's own machine. */
export const openHostApp = Effect.fn("testkit.openHostApp")(function* (route: Route = LOCAL) {
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const token = yield* currentDesktopBootstrapToken(
    DESKTOP_BOOTSTRAP_SECRET,
    (yield* DateTime.now).epochMilliseconds,
  );
  const issued = yield* auth.exchangeBootstrapCredentialForAccessToken(token, undefined, officePc);
  const session = yield* (yield* SessionStore.SessionStore).verify(issued.access_token);
  const requestFrom = (from: Route, path = "/api/projects") =>
    makeRequest({
      path,
      route: from,
      headers: { authorization: `Bearer ${issued.access_token}` },
    });
  return { session, request: requestFrom(route), requestFrom };
});

/** A device paired from elsewhere, signing in with a key the way apps do or by cookie. */
export const pairDevice = Effect.fn("testkit.pairDevice")(function* (
  client: AuthClientMetadata,
  credentialKind: "key" | "cookie" = "key",
  pairingCode?: string,
) {
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const sessions = yield* SessionStore.SessionStore;
  const code = pairingCode ?? (yield* auth.issuePairingCredential()).credential;
  const key = makeDpopKey();
  let token =
    credentialKind === "key"
      ? (yield* auth.exchangeBootstrapCredentialForAccessToken(code, undefined, client, {
          proofKeyThumbprint: key.thumbprint,
        })).access_token
      : (yield* auth.createBrowserSession(code, client)).sessionToken;
  const paired = yield* sessions.verify(token);
  const id = (
    credentialKind === "key" ? `key:${key.thumbprint}` : `session:${paired.sessionId}`
  ) as VerificationCodeDeviceId;

  const requestWith = Effect.fnUntraced(function* (credential: string, path = "/api/projects") {
    if (credentialKind === "cookie") {
      return makeRequest({
        path,
        route: REMOTE,
        cookies: {
          [sessions.cookieName]: token,
          ...(credential === token
            ? {}
            : { [unlockedCookieName(sessions.cookieName)]: credential }),
        },
      });
    }
    const iat = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
    const url = `http://${HOST}${path}`;
    return makeRequest({
      path,
      route: REMOTE,
      headers: {
        authorization: `DPoP ${credential}`,
        dpop: key.sign({ method: "GET", url, token: credential, iat }),
      },
    });
  });

  /** What an app does before its token runs out. */
  const renew = Effect.suspend(() =>
    auth.renewAccessToken(token, key.thumbprint, Effect.void),
  ).pipe(Effect.tap((renewed) => Effect.sync(() => void (token = renewed.access_token))));
  const get = (credential: string = token) =>
    requestWith(credential).pipe(Effect.flatMap(auth.authenticateHttpRequest));
  /** Opens `/ws` the way apps do: a ticket over HTTP, then a proof for it. */
  const connect = Effect.fnUntraced(function* (
    credential: string = token,
    use: AuthWebSocketTicketUse = "rpc",
  ) {
    if (credentialKind === "cookie") {
      return yield* auth.authenticateWebSocketUpgrade(yield* requestWith(credential, "/ws"), use);
    }
    const session = yield* get(credential);
    const ticket = Redacted.value((yield* auth.issueWebSocketTicket(session, { use })).ticket);
    const iat = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
    const dpop = key.sign({ method: "GET", url: `http://${HOST}/ws`, token: ticket, iat });
    return yield* auth.authenticateWebSocketUpgrade(
      makeRequest({ path: `/ws?wsTicket=${ticket}&dpop=${dpop}`, route: REMOTE }),
      use,
    );
  });
  const unlock = Effect.fnUntraced(function* (code: string) {
    if (credentialKind === "key") yield* renew;
    const request = yield* requestWith(token, "/api/auth/verification-code/unlock");
    const session = yield* auth.authenticatePairedClient(request);
    return yield* (yield* VerificationCode.VerificationCode).unlock(
      { session, request },
      client,
      code,
    );
  });
  const state = (credential: string = token) =>
    requestWith(credential, "/api/auth/session").pipe(Effect.flatMap(auth.getSessionState));

  return { id, key, token, session: paired, requestWith, renew, get, connect, unlock, state };
});

/** Turns the feature on from the host's own app and returns the key the authenticator app holds. */
export const requireCodes = Effect.fn("testkit.requireCodes")(function* (
  exemptDevices?: ReadonlyArray<VerificationCodeDeviceId>,
) {
  const host = yield* openHostApp();
  const verificationCode = yield* VerificationCode.VerificationCode;
  const enrollment = yield* verificationCode.enroll(host);
  const secret = Redacted.value(enrollment.secret);
  const now = (yield* DateTime.now).epochMilliseconds;
  yield* verificationCode.confirm(host, {
    enrollmentId: enrollment.enrollmentId,
    code: authenticatorCode(secret, now),
    ...(exemptDevices ? { exemptDevices } : {}),
  });
  return { host, secret };
});
