import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as DateTime from "effect/DateTime";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { AuthSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
} from "@t3tools/contracts/environmentHttp";
import { commandFixture } from "@t3tools/contracts/fork/programFixtures";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as Programs from "./ProgramService.ts";
import * as ProgramHttp from "./http.ts";
import { memorySource, memoryStore } from "./memory.ts";

import { descriptorOf, layerLinkingEnvironment } from "../../peer/PeerLinks.testkit.ts";
const local = layerLinkingEnvironment(descriptorOf("local", "Laptop"));
class TestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.programs) {}

it.effect(
  "requires read scope and returns the shared service snapshot and filtered log even without titles",
  () =>
    Effect.gen(function* () {
      const service = yield* Programs.make({
        source: memorySource([{ ...commandFixture, sessionId: "test" }]).source,
        store: memoryStore(),
        thread: () => Effect.succeed({ state: "idle" }),
        investigate: () => Effect.succeed(ThreadId.make("other")),
      });
      yield* service.refresh();
      let allowed = false;
      const routes = HttpApiBuilder.layer(TestApi).pipe(
        Layer.provide(ProgramHttp.layer.pipe(Layer.provide(local))),
        Layer.provide(Layer.succeed(Programs.ProgramService, service)),
        Layer.provide(
          Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
            Effect.suspend(() =>
              effect.pipe(
                Effect.provideService(EnvironmentAuthenticatedPrincipal, {
                  sessionId: AuthSessionId.make("test"),
                  subject: "cli",
                  method: "bearer-access-token",
                  scopes: new Set<"orchestration:read">(allowed ? ["orchestration:read"] : []),
                }),
              ),
            ),
          ),
        ),
        Layer.provide(Sqlite.layerMemory),
        Layer.provide(HttpPlatform.layer),
        Layer.provide(Etag.layerWeak),
        Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest)),
      );
      const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
      yield* Effect.addFinalizer(() => Effect.promise(dispose));
      const get = (pid?: number) =>
        Effect.promise(() =>
          handler(
            new Request(
              "http://localhost/api/programs" + (pid ? "/log" : ""),
              pid
                ? {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ pid }),
                  }
                : {},
            ),
          ),
        );
      expect((yield* get()).status).toBe(403);
      expect((yield* get(4201)).status).toBe(403);
      allowed = true;
      const titles = { projectNames: {}, threadNames: {} };
      const snapshot = yield* get();
      expect(yield* Effect.promise(() => snapshot.json())).toEqual({
        ...(yield* service.snapshot),
        ...titles,
      });
      const log = yield* get(4201);
      const expected = yield* service.log({ program: commandFixture.id });
      expect(expected.entries.length).toBeGreaterThan(0);
      expect(yield* Effect.promise(() => log.json())).toEqual({ ...expected, ...titles });
      const other = yield* get(123);
      expect(yield* Effect.promise(() => other.json())).toEqual({ entries: [], ...titles });
    }).pipe(Effect.scoped),
);

it.live("accepts only direct short CLI sessions and ignores the actor in the body", () =>
  Effect.gen(function* () {
    let inJob = false;
    const memory = memorySource([{ ...commandFixture, sessionId: "test" }]);
    const service = yield* Programs.make({
      source: {
        ...memory.source,
        caller: (peer) =>
          Effect.sync(() => {
            expect(peer.clientPort).toBeGreaterThan(0);
            expect(peer.serverPort).toBeGreaterThan(0);
            if (!inJob) return { kind: "unknown", why: "outside-job" } as const;
            return { kind: "agent", threadId: ThreadId.make("reviewer") } as const;
          }),
      },
      store: memoryStore(),
      thread: () => Effect.succeed({ state: "idle" }),
      investigate: () => Effect.succeed(ThreadId.make("other")),
    });
    let subject = "desktop",
      minutes = 2,
      operate = false;
    const routes = HttpApiBuilder.layer(TestApi).pipe(
      Layer.provide(ProgramHttp.layer.pipe(Layer.provide(local))),
      Layer.provide(Layer.succeed(Programs.ProgramService, service)),
      Layer.provide(
        Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
          Effect.gen(function* () {
            return yield* effect.pipe(
              Effect.provideService(EnvironmentAuthenticatedPrincipal, {
                sessionId: AuthSessionId.make("test"),
                subject,
                method: "bearer-access-token",
                expiresAt: DateTime.add(yield* DateTime.now, { minutes }),
                scopes: new Set<"orchestration:operate">(operate ? ["orchestration:operate"] : []),
              }),
            );
          }),
        ),
      ),
      Layer.provide(Sqlite.layerMemory),
      Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest)),
    );
    yield* Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const close = { kind: "close", program: commandFixture.id, reason: "done", confirmed: true };
      const keep = {
        kind: "keep",
        program: commandFixture.id,
        purpose: "demo",
        minutes: 30,
        afterwards: "close",
      };
      const post = (
        headers: Record<string, string> = {},
        input: typeof close | typeof keep = close,
      ) =>
        client.post("/api/programs/manage", {
          headers,
          body: HttpBody.jsonUnsafe({ ...input, actor: { kind: "user" } }),
        });
      const named = (input: typeof close | typeof keep = close) =>
        client.post("/api/programs/computer", {
          body: HttpBody.jsonUnsafe({
            target: { nameOrId: "laptop" },
            command: { kind: "manage", input },
            asUser: true,
          }),
        });
      expect((yield* named()).status).toBe(403);
      expect((yield* post()).status).toBe(403);
      operate = true;
      const rejected = { actor: { kind: "unknown", why: "client" }, result: { kind: "read-only" } };
      expect(yield* (yield* post()).json).toEqual(rejected);
      expect(yield* (yield* named()).json).toMatchObject({ document: { value: rejected } });
      subject = "cli";
      minutes = 10;
      expect(yield* (yield* post()).json).toEqual(rejected);
      minutes = 2;
      expect(yield* (yield* post({ "x-forwarded-for": "192.0.2.1" })).json).toEqual(rejected);
      const outside = {
        actor: { kind: "unknown", why: "outside-job" },
        result: { kind: "read-only" },
      };
      for (const input of [close, keep]) {
        expect(yield* (yield* post({}, input)).json).toEqual(outside);
        expect(yield* (yield* named(input)).json).toMatchObject({ document: { value: outside } });
      }
      for (const enabled of [true, false]) {
        const response = yield* client.post("/api/programs/switch", {
          body: HttpBody.jsonUnsafe({ enabled }),
        });
        expect(response.status).toBe(404);
      }
      expect(memory.programs.size).toBe(1);
      expect((yield* service.log({})).entries).toHaveLength(0);
      inJob = true;
      expect(yield* (yield* post()).json).toMatchObject({
        actor: { kind: "agent", threadId: "reviewer" },
        result: { kind: "asked" },
      });
      expect(yield* (yield* named()).json).toMatchObject({
        computer: { environmentId: "local" },
        document: { value: { actor: { kind: "agent" }, result: { kind: "asked" } } },
      });
      expect(memory.programs.size).toBe(1);
    }).pipe(
      Effect.provide(
        HttpRouter.serve(routes, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.provideMerge(NodeHttpServer.layerTest),
        ),
      ),
    );
  }),
);
