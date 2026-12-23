import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthAccessTokenType,
  AuthEnvironmentBootstrapTokenType,
  AuthTokenExchangeGrantType,
  EnvironmentHttpApi,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import { currentDesktopBootstrapToken } from "@t3tools/shared/desktopBootstrapToken";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpRouter from "effect/http/HttpRouter";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import { makeDpopKey } from "./dpop.testkit.ts";
import * as AuthHttp from "./http.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import * as SessionStore from "./SessionStore.ts";

const DEV_TOKEN = "reusable-dev-auth-token-that-is-long-enough";
const OFFICE_ORIGIN = "https://office.example.test";
const OFFICE_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const DESKTOP_BOOTSTRAP_SECRET = "desktop-secret";

interface DesktopRoute {
  readonly peer: string | undefined;
  readonly headers?: Record<string, string>;
}

const requestMetadata = {
  deviceType: "desktop" as const,
  os: "Windows",
  browser: "Chrome",
  ipAddress: "192.168.1.23",
};

const layerOfficeAuth = (
  env: Record<string, string>,
  overrides?: Partial<ServerConfig.ServerConfig["Service"]>,
) => {
  const platformLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const configLayer = Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      return {
        ...config,
        mode: "web" as const,
        devUrl: new URL("http://127.0.0.1:5173"),
        devAuthToken: Redacted.make(DEV_TOKEN),
        ...overrides,
      } satisfies ServerConfig.ServerConfig["Service"];
    }),
  ).pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-office-auth-test-" })),
    Layer.provide(platformLayer),
  );

  return EnvironmentAuth.layer.pipe(
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ServerEnvironment.layerIdentity),
    Layer.provide(configLayer),
    Layer.provide(platformLayer),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
  );
};

class OfficeAuthTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.auth) {}

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const postJson = (path: string, body: unknown, headers?: Readonly<Record<string, string>>) =>
  new Request(`http://127.0.0.1${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: encodeJson(body),
  });

it.effect("consumes office codes once and refuses an office cookie after disconnect", () =>
  Effect.gen(function* () {
    const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const sessions = yield* SessionStore.SessionStore;
    const request = (url: string, token?: string) =>
      HttpServerRequest.fromWeb(
        new Request(url, {
          headers: {
            host: new URL(url).host,
            origin: new URL(url).origin,
            "x-forwarded-proto": "https",
            ...(token ? { cookie: sessions.cookieName + "=" + token } : {}),
          },
        }),
      );

    const login = request(OFFICE_ORIGIN + "/api/auth/browser-session");
    expect((yield* serverAuth.getSessionState(login)).auth.officeSessionRequired).toBe(true);

    yield* TestClock.setTime(59_000);
    const pair = yield* serverAuth.issuePairingCredential({ scopes: ["orchestration:read"] });
    const denied = yield* Effect.flip(
      serverAuth.createBrowserSession(pair.credential, requestMetadata, undefined, login),
    );
    expect(denied._tag).toBe("ServerAuthInvalidCredentialError");

    // RFC 6238 Appendix B, truncated to the six digits Google Authenticator displays.
    const issued = yield* serverAuth.createBrowserSession(
      "287082",
      requestMetadata,
      undefined,
      login,
    );
    expect(issued.response.expiresAt.epochMilliseconds).toBe(59_000 + 8 * 60 * 60 * 1_000);
    expect(issued.response.scopes).toContain("orchestration:operate");
    expect(issued.response.scopes).not.toContain("access:write");
    const replay = yield* Effect.flip(
      serverAuth.createBrowserSession("287082", requestMetadata, undefined, login),
    );
    expect(replay._tag).toBe("ServerAuthInvalidCredentialError");

    const socket = request(OFFICE_ORIGIN + "/ws", issued.sessionToken);
    const authorization = yield* serverAuth.authenticateWebSocketUpgrade(socket, "rpc");
    expect(yield* serverAuth.claimOfficeSocket(authorization)).toBe(true);
    expect(yield* serverAuth.claimOfficeSocket(authorization)).toBe(false);
    expect((yield* serverAuth.getSessionState(socket)).authenticated).toBe(true);
    expect(
      (yield* serverAuth.getSessionState(
        request("https://other.example.test/ws", issued.sessionToken),
      )).authenticated,
    ).toBe(false);
    yield* serverAuth.closeOfficeSocket(authorization);
    expect((yield* serverAuth.getSessionState(socket)).authenticated).toBe(false);
    expect((yield* Effect.flip(serverAuth.authenticateWebSocketUpgrade(socket, "rpc")))._tag).toBe(
      "ServerAuthInvalidCredentialError",
    );
  }).pipe(
    Effect.provide(
      layerOfficeAuth({
        T3CODE_OFFICE_ORIGIN: OFFICE_ORIGIN,
        T3CODE_OFFICE_TOTP_SECRET: OFFICE_SECRET,
      }),
    ),
  ),
);

it.effect(
  "allows trusted private devices to bypass office TOTP while restricting allowlist management to the designated local admin device",
  () => {
    const adminKey = makeDpopKey();
    const serverKey = makeDpopKey();
    const officeKey = makeDpopKey();

    return Effect.gen(function* () {
      yield* TestClock.setTime(59_000);
      const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
      const sessions = yield* SessionStore.SessionStore;
      const iat = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);

      const makeDpopRequest = (
        key: ReturnType<typeof makeDpopKey>,
        token: string,
        input: { readonly host: string; readonly proto: "http" | "https"; readonly path: string },
      ) => {
        const url = `${input.proto}://${input.host}${input.path}`;
        return {
          method: "GET",
          protocol: input.proto,
          url: input.path,
          cookies: {},
          headers: {
            host: input.host,
            authorization: `DPoP ${token}`,
            dpop: key.sign({ method: "GET", url, token, iat }),
          },
        } as unknown as Parameters<
          EnvironmentAuth.EnvironmentAuth["Service"]["authenticateHttpRequest"]
        >[0];
      };

      const loopbackTokenRequest = HttpServerRequest.fromWeb(
        new Request("http://127.0.0.1:3773/oauth/token", {
          method: "POST",
          headers: { host: "127.0.0.1:3773" },
        }),
      );
      const adminPairing = yield* serverAuth.issuePairingCredential({ label: "Private PC" });
      const adminToken = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
        adminPairing.credential,
        undefined,
        requestMetadata,
        { proofKeyThumbprint: adminKey.thumbprint, request: loopbackTokenRequest },
      );
      const adminSession = yield* sessions.verify(adminToken.access_token);

      const serverPairing = yield* serverAuth.issuePairingCredential({ label: "Private Server" });
      const serverToken = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
        serverPairing.credential,
        undefined,
        requestMetadata,
        { proofKeyThumbprint: serverKey.thumbprint, request: loopbackTokenRequest },
      );
      const serverSession = yield* sessions.verify(serverToken.access_token);

      const adminState = yield* serverAuth.getSessionState(
        makeDpopRequest(adminKey, adminToken.access_token, {
          host: "127.0.0.1:3773",
          proto: "http",
          path: "/api/auth/session",
        }),
      );
      expect(adminState.authenticated).toBe(true);
      expect(adminState.canManageOfficeTrustedDevices).toBe(true);

      const serverState = yield* serverAuth.getSessionState(
        makeDpopRequest(serverKey, serverToken.access_token, {
          host: "127.0.0.1:3773",
          proto: "http",
          path: "/api/auth/session",
        }),
      );
      expect(serverState.authenticated).toBe(true);
      expect(serverState.canManageOfficeTrustedDevices).toBeUndefined();

      // Before allowlisting, non-loopback hosts (including trailing-dot Host variants and
      // alternate remote hosts) all enforce office policy by default (Option A).
      for (const host of ["office.example.test", "office.example.test.", "other.example.test"]) {
        expect(
          (yield* Effect.flip(
            serverAuth.authenticateHttpRequest(
              makeDpopRequest(serverKey, serverToken.access_token, {
                host,
                proto: "https",
                path: "/api/auth/session",
              }),
            ),
          ))._tag,
        ).toBe("ServerAuthInvalidCredentialError");
      }

      // Designated admin can still inspect allowlist remotely before adding itself.
      const remoteAdminState = yield* serverAuth.getSessionState(
        makeDpopRequest(adminKey, adminToken.access_token, {
          host: "office.example.test",
          proto: "https",
          path: "/api/auth/session",
        }),
      );
      expect(remoteAdminState.authenticated).toBe(true);
      expect(remoteAdminState.canManageOfficeTrustedDevices).toBe(true);

      const addedAdmin = yield* serverAuth.addOfficeTrustedDevice(adminSession, {
        proofKeyThumbprint: adminKey.thumbprint,
        label: "Private PC",
      });
      expect(addedAdmin.proofKeyThumbprint).toBe(adminKey.thumbprint);
      const addedServer = yield* serverAuth.addOfficeTrustedDevice(adminSession, {
        proofKeyThumbprint: serverKey.thumbprint,
        label: "Private Server",
      });
      expect(addedServer.proofKeyThumbprint).toBe(serverKey.thumbprint);
      const listed = yield* serverAuth.listOfficeTrustedDevices(adminSession);
      expect(listed.map((device) => device.proofKeyThumbprint)).toEqual(
        expect.arrayContaining([adminKey.thumbprint, serverKey.thumbprint]),
      );

      for (const [key, token, session] of [
        [adminKey, adminToken.access_token, adminSession] as const,
        [serverKey, serverToken.access_token, serverSession] as const,
      ]) {
        const authed = yield* serverAuth.authenticateHttpRequest(
          makeDpopRequest(key, token, {
            host: "office.example.test",
            proto: "https",
            path: "/api/auth/session",
          }),
        );
        expect(authed.proofKeyThumbprint).toBe(key.thumbprint);

        const rpcTicket = yield* serverAuth.issueWebSocketTicket(session, { use: "rpc" });
        const wsUpgrade = {
          method: "GET",
          protocol: "https",
          url: `/ws?wsTicket=${Redacted.value(rpcTicket.ticket)}&dpop=${key.sign({
            method: "GET",
            url: "https://office.example.test/ws",
            token: Redacted.value(rpcTicket.ticket),
            iat,
          })}`,
          cookies: {},
          headers: { host: "office.example.test" },
        } as unknown as Parameters<
          EnvironmentAuth.EnvironmentAuth["Service"]["authenticateWebSocketUpgrade"]
        >[0];
        const wsSession = yield* serverAuth.authenticateWebSocketUpgrade(wsUpgrade, "rpc");
        expect(wsSession.proofKeyThumbprint).toBe(key.thumbprint);

        // Media tickets omit jkt; office mode resolves the session's bound thumbprint.
        const mediaTicket = yield* serverAuth.issueWebSocketTicket(session, { use: "media" });
        const mediaUpgrade = {
          method: "GET",
          protocol: "https",
          url: `/api/media?wsTicket=${Redacted.value(mediaTicket.ticket)}`,
          cookies: {},
          headers: { host: "office.example.test" },
        } as unknown as Parameters<
          EnvironmentAuth.EnvironmentAuth["Service"]["authenticateWebSocketUpgrade"]
        >[0];
        const mediaSession = yield* serverAuth.authenticateWebSocketUpgrade(mediaUpgrade, "media");
        expect(mediaSession.sessionId).toBe(session.sessionId);
      }

      // MCP bearer tokens are rejected on office-protected remote routes (M1).
      const mcpIssued = yield* serverAuth.issueMcpClientSession({
        access: "read-only",
        label: "Remote MCP",
        peerLink: false,
        client: requestMetadata,
      });
      expect(
        (yield* Effect.flip(
          serverAuth.authenticateMcpClient({
            method: "POST",
            protocol: "https",
            url: "/mcp",
            cookies: {},
            headers: {
              host: "office.example.test",
              authorization: `Bearer ${mcpIssued.token}`,
            },
          } as never),
        ))._tag,
      ).toBe("ServerAuthInvalidCredentialError");
      const loopbackMcp = yield* serverAuth.authenticateMcpClient({
        method: "POST",
        protocol: "http",
        url: "/mcp",
        cookies: {},
        headers: {
          host: "127.0.0.1:3773",
          authorization: `Bearer ${mcpIssued.token}`,
        },
      } as never);
      expect(loopbackMcp.access).toBe("read-only");

      const officePairing = yield* serverAuth.issuePairingCredential({ label: "Office PC" });
      const officeOriginRequest = {
        method: "POST",
        protocol: "https",
        url: "/oauth/token",
        cookies: {},
        headers: {
          host: "office.example.test",
          origin: OFFICE_ORIGIN,
        },
      } as unknown as Parameters<
        EnvironmentAuth.EnvironmentAuth["Service"]["authenticateHttpRequest"]
      >[0];
      expect(
        (yield* Effect.flip(
          serverAuth.exchangeBootstrapCredentialForAccessToken(
            officePairing.credential,
            undefined,
            requestMetadata,
            { proofKeyThumbprint: officeKey.thumbprint, request: officeOriginRequest },
          ),
        ))._tag,
      ).toBe("ServerAuthInvalidCredentialError");

      const officeTotpSession = yield* serverAuth.createBrowserSession(
        "287082",
        requestMetadata,
        undefined,
        {
          protocol: "https",
          url: "/api/auth/browser-session",
          cookies: {},
          headers: {
            host: "office.example.test",
            origin: OFFICE_ORIGIN,
          },
        } as never,
      );
      const officeVerified = yield* sessions.verify(officeTotpSession.sessionToken);
      for (const nonAdmin of [officeVerified, serverSession]) {
        expect((yield* Effect.flip(serverAuth.listOfficeTrustedDevices(nonAdmin)))._tag).toBe(
          "ServerAuthOfficeTrustedAdminRequiredError",
        );
        expect(
          (yield* Effect.flip(
            serverAuth.addOfficeTrustedDevice(nonAdmin, {
              proofKeyThumbprint: officeKey.thumbprint,
            }),
          ))._tag,
        ).toBe("ServerAuthOfficeTrustedAdminRequiredError");
        expect(
          (yield* Effect.flip(serverAuth.removeOfficeTrustedDevice(nonAdmin, serverKey.thumbprint)))
            ._tag,
        ).toBe("ServerAuthOfficeTrustedAdminRequiredError");
      }

      expect(yield* serverAuth.removeOfficeTrustedDevice(adminSession, serverKey.thumbprint)).toBe(
        true,
      );
      for (const host of ["office.example.test", "office.example.test.", "other.example.test"]) {
        expect(
          (yield* Effect.flip(
            serverAuth.authenticateHttpRequest(
              makeDpopRequest(serverKey, serverToken.access_token, {
                host,
                proto: "https",
                path: "/api/auth/session",
              }),
            ),
          ))._tag,
        ).toBe("ServerAuthInvalidCredentialError");
      }

      const serverTicketAfterRemove = yield* serverAuth.issueWebSocketTicket(serverSession, {
        use: "rpc",
      });
      expect(
        (yield* Effect.flip(
          serverAuth.authenticateWebSocketUpgrade(
            {
              method: "GET",
              protocol: "https",
              url: `/ws?wsTicket=${Redacted.value(serverTicketAfterRemove.ticket)}&dpop=${serverKey.sign(
                {
                  method: "GET",
                  url: "https://office.example.test/ws",
                  token: Redacted.value(serverTicketAfterRemove.ticket),
                  iat,
                },
              )}`,
              cookies: {},
              headers: { host: "office.example.test" },
            } as never,
            "rpc",
          ),
        ))._tag,
      ).toBe("ServerAuthInvalidCredentialError");

      const serverMediaAfterRemove = yield* serverAuth.issueWebSocketTicket(serverSession, {
        use: "media",
      });
      expect(
        (yield* Effect.flip(
          serverAuth.authenticateWebSocketUpgrade(
            {
              method: "GET",
              protocol: "https",
              url: `/api/media?wsTicket=${Redacted.value(serverMediaAfterRemove.ticket)}`,
              cookies: {},
              headers: { host: "office.example.test" },
            } as never,
            "media",
          ),
        ))._tag,
      ).toBe("ServerAuthInvalidCredentialError");

      expect(
        (yield* Effect.flip(
          serverAuth.renewAccessToken(serverToken.access_token, serverKey.thumbprint, Effect.void, {
            method: "POST",
            protocol: "https",
            url: "/oauth/token",
            cookies: {},
            headers: { host: "office.example.test" },
          } as never),
        ))._tag,
      ).toBe("ServerAuthInvalidCredentialError");
    }).pipe(
      Effect.provide(
        layerOfficeAuth({
          T3CODE_OFFICE_ORIGIN: OFFICE_ORIGIN,
          T3CODE_OFFICE_TOTP_SECRET: OFFICE_SECRET,
          T3CODE_OFFICE_TRUSTED_ADMIN_THUMBPRINT: adminKey.thumbprint,
          T3CODE_OFFICE_ALLOW_LOOPBACK_BYPASS: "true",
        }),
      ),
    );
  },
);

it.effect(
  "fails closed on allowlist management when admin thumbprint is unset and enforces TOTP skew and rate limiting",
  () =>
    Effect.gen(function* () {
      const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
      const sessions = yield* SessionStore.SessionStore;
      const key = makeDpopKey();
      const pairing = yield* serverAuth.issuePairingCredential({ label: "Unconfigured Admin" });
      // Omitting request must fail closed when office mode is enabled.
      expect(
        (yield* Effect.flip(
          serverAuth.exchangeBootstrapCredentialForAccessToken(
            pairing.credential,
            undefined,
            requestMetadata,
            { proofKeyThumbprint: key.thumbprint },
          ),
        ))._tag,
      ).toBe("ServerAuthInvalidCredentialError");
      const loopbackTokenRequest = HttpServerRequest.fromWeb(
        new Request("http://127.0.0.1:3773/oauth/token", {
          method: "POST",
          headers: { host: "127.0.0.1:3773" },
        }),
      );
      const token = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
        pairing.credential,
        undefined,
        requestMetadata,
        { proofKeyThumbprint: key.thumbprint, request: loopbackTokenRequest },
      );
      const session = yield* sessions.verify(token.access_token);

      expect((yield* Effect.flip(serverAuth.listOfficeTrustedDevices(session)))._tag).toBe(
        "ServerAuthOfficeTrustedAdminRequiredError",
      );

      const login = HttpServerRequest.fromWeb(
        new Request(OFFICE_ORIGIN + "/api/auth/browser-session", {
          headers: {
            host: "office.example.test",
            origin: OFFICE_ORIGIN,
            "x-forwarded-proto": "https",
          },
        }),
      );
      // Step 2 (60s-89s) accepts step 1's code ("287082") for mild phone clock skew.
      yield* TestClock.setTime(65_000);
      const acceptedSkew = yield* serverAuth.createBrowserSession(
        "287082",
        requestMetadata,
        undefined,
        login,
      );
      expect(acceptedSkew.response.authenticated).toBe(true);

      // Five consecutive wrong attempts lock out further attempts in the 15-minute window.
      yield* TestClock.setTime(120_000);
      for (let attempt = 0; attempt < 5; attempt++) {
        expect(
          (yield* Effect.flip(
            serverAuth.createBrowserSession("000000", requestMetadata, undefined, login),
          ))._tag,
        ).toBe("ServerAuthInvalidCredentialError");
      }
      yield* TestClock.setTime(150_000);
      expect(
        (yield* Effect.flip(
          serverAuth.createBrowserSession("000000", requestMetadata, undefined, login),
        ))._tag,
      ).toBe("ServerAuthInvalidCredentialError");
    }).pipe(
      Effect.provide(
        layerOfficeAuth({
          T3CODE_OFFICE_ORIGIN: OFFICE_ORIGIN,
          T3CODE_OFFICE_TOTP_SECRET: OFFICE_SECRET,
          T3CODE_OFFICE_ALLOW_LOOPBACK_BYPASS: "true",
        }),
      ),
    ),
);

it.effect(
  "allows local loopback sessions to manage the allowlist only when T3CODE_OFFICE_ALLOW_LOCAL_ADMIN is enabled",
  () =>
    Effect.gen(function* () {
      const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
      const sessions = yield* SessionStore.SessionStore;
      const pairing = yield* serverAuth.issuePairingCredential({ label: "Local Desktop" });
      const browser = yield* serverAuth.createBrowserSession(pairing.credential, requestMetadata);
      const localSession = yield* sessions.verify(browser.sessionToken);

      const loopbackRequest = HttpServerRequest.fromWeb(
        new Request("http://127.0.0.1:3773/api/auth/session", {
          headers: {
            host: "127.0.0.1:3773",
            cookie: `${sessions.cookieName}=${browser.sessionToken}`,
          },
        }),
      );
      const remoteRequest = HttpServerRequest.fromWeb(
        new Request(`${OFFICE_ORIGIN}/api/auth/office-trusted-devices`, {
          headers: {
            host: "office.example.test",
            "x-forwarded-proto": "https",
          },
        }),
      );

      const state = yield* serverAuth.getSessionState(loopbackRequest);
      expect(state.authenticated).toBe(true);
      expect(state.canManageOfficeTrustedDevices).toBe(true);

      const serverKey = makeDpopKey();
      const added = yield* serverAuth.addOfficeTrustedDevice(
        localSession,
        { proofKeyThumbprint: serverKey.thumbprint, label: "Private Server" },
        loopbackRequest,
      );
      expect(added.proofKeyThumbprint).toBe(serverKey.thumbprint);
      expect(
        (yield* serverAuth.listOfficeTrustedDevices(localSession, loopbackRequest)).map(
          (device) => device.proofKeyThumbprint,
        ),
      ).toEqual([serverKey.thumbprint]);
      expect(
        yield* serverAuth.removeOfficeTrustedDevice(
          localSession,
          serverKey.thumbprint,
          loopbackRequest,
        ),
      ).toBe(true);

      // Even with T3CODE_OFFICE_ALLOW_LOCAL_ADMIN=true, non-loopback requests are still denied.
      expect(
        (yield* Effect.flip(serverAuth.listOfficeTrustedDevices(localSession, remoteRequest)))._tag,
      ).toBe("ServerAuthOfficeTrustedAdminRequiredError");
    }).pipe(
      Effect.provide(
        layerOfficeAuth({
          T3CODE_OFFICE_ORIGIN: OFFICE_ORIGIN,
          T3CODE_OFFICE_TOTP_SECRET: OFFICE_SECRET,
          T3CODE_OFFICE_ALLOW_LOCAL_ADMIN: "true",
        }),
      ),
    ),
);

// The web handler runs on its own runtime, so proofs need wall-clock time.
it.live("enforces designated admin device identity on office trusted device HTTP endpoints", () => {
  const adminKey = makeDpopKey();
  const serverKey = makeDpopKey();
  const configLayer = Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      return {
        ...config,
        mode: "web" as const,
        devUrl: new URL("http://127.0.0.1:5173"),
        devAuthToken: Redacted.make(DEV_TOKEN),
      } satisfies ServerConfig.ServerConfig["Service"];
    }),
  ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-office-http-test-" })));
  const officeRoutes = HttpApiBuilder.layer(OfficeAuthTestApi).pipe(
    Layer.provide(AuthHttp.layer),
    Layer.provide(AuthHttp.layerAuthenticatedAuth),
    Layer.provideMerge(
      layerOfficeAuth({
        T3CODE_OFFICE_ORIGIN: OFFICE_ORIGIN,
        T3CODE_OFFICE_TOTP_SECRET: OFFICE_SECRET,
        T3CODE_OFFICE_TRUSTED_ADMIN_THUMBPRINT: adminKey.thumbprint,
      }),
    ),
    Layer.provide(configLayer),
    Layer.provideMerge(
      HttpPlatform.layer.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        Layer.provideMerge(Etag.layerWeak),
      ),
    ),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

  return Effect.gen(function* () {
    const random = yield* SecureRandom.SecureRandom;
    const iat = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
    const memorySecrets = new Map<string, Uint8Array>();
    const secretStore = ServerSecretStore.ServerSecretStore.of({
      get: (name) => Effect.succeed(Option.fromNullishOr(memorySecrets.get(name))),
      set: (name, value) => Effect.sync(() => void memorySecrets.set(name, value)),
      create: (name, value) =>
        Effect.sync(() => {
          if (memorySecrets.has(name)) return false;
          memorySecrets.set(name, value);
          return true;
        }),
      getOrCreateRandom: (name, byteLength) =>
        Effect.sync(() => {
          const existing = memorySecrets.get(name);
          if (existing) return existing;
          const generated = new Uint8Array(byteLength);
          memorySecrets.set(name, generated);
          return generated;
        }),
      remove: (name) => Effect.sync(() => void memorySecrets.delete(name)),
    });
    const requestContext = Context.make(SecureRandom.SecureRandom, random).pipe(
      Context.add(ServerSecretStore.ServerSecretStore, secretStore),
    );
    const tokenUrl = "http://127.0.0.1/oauth/token";
    const exchangeDpopToken = async (
      handler: (request: Request, context: typeof requestContext) => Promise<Response>,
      key: ReturnType<typeof makeDpopKey>,
    ) => {
      const res = await handler(
        new Request(tokenUrl, {
          method: "POST",
          headers: {
            host: "127.0.0.1",
            dpop: key.sign({ method: "POST", url: tokenUrl, token: "", iat }),
          },
          body: new URLSearchParams({
            grant_type: AuthTokenExchangeGrantType,
            subject_token: DEV_TOKEN,
            subject_token_type: AuthEnvironmentBootstrapTokenType,
            requested_token_type: AuthAccessTokenType,
          }),
        }),
        requestContext,
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { access_token: string };
      return body.access_token;
    };

    return yield* Effect.acquireUseRelease(
      Effect.sync(() => HttpRouter.toWebHandler(officeRoutes, { disableLogger: true })),
      (environment) =>
        Effect.promise(async () => {
          const adminToken = await exchangeDpopToken(environment.handler, adminKey);
          // Default-deny: loopback Host header does not bypass office policy without opt-in.
          const deniedBeforeAllowlist = await environment.handler(
            new Request(tokenUrl, {
              method: "POST",
              headers: {
                host: "127.0.0.1",
                dpop: serverKey.sign({ method: "POST", url: tokenUrl, token: "", iat }),
              },
              body: new URLSearchParams({
                grant_type: AuthTokenExchangeGrantType,
                subject_token: DEV_TOKEN,
                subject_token_type: AuthEnvironmentBootstrapTokenType,
                requested_token_type: AuthAccessTokenType,
              }),
            }),
            requestContext,
          );
          expect(deniedBeforeAllowlist.status).toBe(401);

          const addUrl = "http://127.0.0.1/api/auth/office-trusted-devices/add";
          const addRes = await environment.handler(
            postJson(
              "/api/auth/office-trusted-devices/add",
              { proofKeyThumbprint: serverKey.thumbprint, label: "Private Server" },
              {
                host: "127.0.0.1",
                authorization: `DPoP ${adminToken}`,
                dpop: adminKey.sign({ method: "POST", url: addUrl, token: adminToken, iat }),
              },
            ),
            requestContext,
          );
          expect(addRes.status).toBe(200);

          const serverToken = await exchangeDpopToken(environment.handler, serverKey);

          const listUrl = "http://127.0.0.1/api/auth/office-trusted-devices";
          const listRes = await environment.handler(
            new Request(listUrl, {
              method: "GET",
              headers: {
                host: "127.0.0.1",
                authorization: `DPoP ${adminToken}`,
                dpop: adminKey.sign({ method: "GET", url: listUrl, token: adminToken, iat }),
              },
            }),
            requestContext,
          );
          expect(listRes.status).toBe(200);
          expect(await listRes.json()).toMatchObject({
            devices: [{ proofKeyThumbprint: serverKey.thumbprint, label: "Private Server" }],
          });

          const serverListRes = await environment.handler(
            new Request(listUrl, {
              method: "GET",
              headers: {
                host: "127.0.0.1",
                authorization: `DPoP ${serverToken}`,
                dpop: serverKey.sign({ method: "GET", url: listUrl, token: serverToken, iat }),
              },
            }),
            requestContext,
          );
          expect(serverListRes.status).toBe(403);

          const removeUrl = "http://127.0.0.1/api/auth/office-trusted-devices/remove";
          const serverRemoveRes = await environment.handler(
            postJson(
              "/api/auth/office-trusted-devices/remove",
              { proofKeyThumbprint: serverKey.thumbprint },
              {
                host: "127.0.0.1",
                authorization: `DPoP ${serverToken}`,
                dpop: serverKey.sign({ method: "POST", url: removeUrl, token: serverToken, iat }),
              },
            ),
            requestContext,
          );
          expect(serverRemoveRes.status).toBe(403);

          const adminRemoveRes = await environment.handler(
            postJson(
              "/api/auth/office-trusted-devices/remove",
              { proofKeyThumbprint: serverKey.thumbprint },
              {
                host: "127.0.0.1",
                authorization: `DPoP ${adminToken}`,
                dpop: adminKey.sign({ method: "POST", url: removeUrl, token: adminToken, iat }),
              },
            ),
            requestContext,
          );
          expect(adminRemoveRes.status).toBe(200);
          expect(await adminRemoveRes.json()).toEqual({ removed: true });
        }),
      (environment) => Effect.promise(() => environment.dispose()),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
});

it.effect("accepts a +1 step phone clock skew office code once without allowing replay", () =>
  Effect.gen(function* () {
    const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const login = HttpServerRequest.fromWeb(
      new Request(OFFICE_ORIGIN + "/api/auth/browser-session", {
        headers: {
          host: new URL(OFFICE_ORIGIN).host,
          origin: OFFICE_ORIGIN,
          "x-forwarded-proto": "https",
        },
      }),
    );

    // At t = 29_000 (step 0), step 1 (t = 59_000) has RFC 6238 code "287082".
    yield* TestClock.setTime(29_000);
    const issued = yield* serverAuth.createBrowserSession(
      "287082",
      requestMetadata,
      undefined,
      login,
    );
    expect(issued.response.expiresAt.epochMilliseconds).toBe(29_000 + 8 * 60 * 60 * 1_000);

    // Replaying the same +1 step code even after the clock reaches step 1 must fail.
    yield* TestClock.setTime(59_000);
    const replayed = yield* Effect.flip(
      serverAuth.createBrowserSession("287082", requestMetadata, undefined, login),
    );
    expect(replayed._tag).toBe("ServerAuthInvalidCredentialError");
  }).pipe(
    Effect.provide(
      layerOfficeAuth({
        T3CODE_OFFICE_ORIGIN: OFFICE_ORIGIN,
        T3CODE_OFFICE_TOTP_SECRET: OFFICE_SECRET,
      }),
    ),
  ),
);

it.effect(
  "keeps the host's own desktop app signed in without admitting its credential elsewhere",
  () =>
    Effect.gen(function* () {
      const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
      const sessions = yield* SessionStore.SessionStore;
      const now = yield* DateTime.now;
      const desktopToken = yield* currentDesktopBootstrapToken(
        DESKTOP_BOOTSTRAP_SECRET,
        now.epochMilliseconds,
      );
      const request = (path: string, route: DesktopRoute, headers?: Record<string, string>) =>
        ({
          method: "GET",
          protocol: "http",
          url: path,
          cookies: {},
          source: { socket: { remoteAddress: route.peer } },
          headers: { host: "127.0.0.1:3773", ...route.headers, ...headers },
        }) as unknown as HttpServerRequest.HttpServerRequest;
      const exchange = (credential: string, route: DesktopRoute) =>
        serverAuth.exchangeBootstrapCredentialForAccessToken(
          credential,
          undefined,
          requestMetadata,
          {
            request: request("/oauth/token", route),
          },
        );

      const issued = yield* exchange(desktopToken, { peer: "127.0.0.1" });
      const bearer = { authorization: `Bearer ${issued.access_token}` };
      const session = yield* sessions.verify(issued.access_token);
      const upgrade = (route: DesktopRoute) =>
        serverAuth
          .issueWebSocketTicket(session, { use: "rpc" })
          .pipe(
            Effect.flatMap(({ ticket }) =>
              serverAuth.authenticateWebSocketUpgrade(
                request(`/ws?wsTicket=${Redacted.value(ticket)}`, route),
                "rpc",
              ),
            ),
          );
      for (const peer of ["127.0.0.1", "::ffff:127.0.0.1", "::1"]) {
        expect(
          (yield* serverAuth.authenticateHttpRequest(request("/api/state", { peer }, bearer)))
            .sessionId,
        ).toBe(session.sessionId);
        expect((yield* upgrade({ peer })).sessionId).toBe(session.sessionId);
      }

      const elsewhere: ReadonlyArray<DesktopRoute> = [
        { peer: "100.64.0.9" },
        { peer: undefined },
        { peer: "127.0.0.1", headers: { "x-forwarded-for": "100.64.0.9" } },
        { peer: "127.0.0.1", headers: { forwarded: "for=100.64.0.9" } },
        { peer: "127.0.0.1", headers: { "cf-ray": "8f1a" } },
        { peer: "127.0.0.1", headers: { host: "office.example.test" } },
      ];
      for (const route of elsewhere) {
        const denied = [
          yield* Effect.flip(exchange(desktopToken, route)),
          yield* Effect.flip(
            serverAuth.authenticateHttpRequest(request("/api/state", route, bearer)),
          ),
          yield* Effect.flip(upgrade(route)),
        ];
        expect(denied.map((error) => error._tag)).toEqual(
          denied.map(() => "ServerAuthInvalidCredentialError"),
        );
      }

      // Loopback alone proves nothing: other credentials still need a trusted device.
      const pairing = yield* serverAuth.issuePairingCredential({ label: "Local browser" });
      for (const credential of [pairing.credential, DEV_TOKEN]) {
        expect((yield* Effect.flip(exchange(credential, { peer: "127.0.0.1" })))._tag).toBe(
          "ServerAuthInvalidCredentialError",
        );
      }
    }).pipe(
      Effect.provide(
        Layer.merge(
          layerOfficeAuth(
            { T3CODE_OFFICE_ORIGIN: OFFICE_ORIGIN, T3CODE_OFFICE_TOTP_SECRET: OFFICE_SECRET },
            { mode: "desktop", desktopBootstrapSecret: DESKTOP_BOOTSTRAP_SECRET },
          ),
          NodeCrypto.layer,
        ),
      ),
    ),
);
