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
        Layer.provide(ProgramHttp.layer),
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
