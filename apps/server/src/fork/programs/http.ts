import * as Layer from "effect/Layer";
import * as Clock from "effect/Clock";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import { isLoopbackPeerRequest } from "../../auth/utils.ts";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";

import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";

import * as Effect from "effect/Effect";

import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import {
  annotateEnvironmentRequest,
  failEnvironmentInternal,
  requireEnvironmentScope,
} from "../../auth/http.ts";
import { onComputer } from "./computer.ts";
import * as Programs from "./ProgramService.ts";

const cliPeer = Effect.gen(function* () {
  const session = yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
  const request = yield* HttpServerRequest.HttpServerRequest;
  const { socket } = request.source as { socket?: import("node:net").Socket };
  const remaining = (session.expiresAt?.epochMilliseconds ?? 0) - (yield* Clock.currentTimeMillis);
  const peer =
    session.subject === "cli" &&
    session.method === "bearer-access-token" &&
    remaining > 0 &&
    remaining <= 120000 &&
    isLoopbackPeerRequest(request) &&
    socket?.remotePort &&
    socket.localPort &&
    socket.remoteAddress === socket.localAddress &&
    ["::1", "127.0.0.1", "::ffff:127.0.0.1"].includes(socket.remoteAddress ?? "")
      ? {
          clientPort: socket.remotePort,
          serverPort: socket.localPort,
          ipv6: socket.remoteAddress === "::1",
        }
      : null;
  return peer;
});

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "programs",
  Effect.fnUntraced(function* (handlers) {
    const programs = yield* Programs.ProgramService;
    const { withTitles } = programs;
    const context = yield* Effect.context<Effect.Services<ReturnType<typeof onComputer>>>();
    return handlers
      .handle(
        "computer",
        Effect.fn("environment.programs.computer")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          const { command, target } = args.payload;
          const peer =
            command.kind === "manage"
              ? yield* cliPeer
              : yield* requireEnvironmentScope(AuthOrchestrationReadScope).pipe(Effect.as(null));
          return yield* onComputer(target, command, peer).pipe(Effect.provide(context));
        }),
      )
      .handle(
        "snapshot",
        Effect.fn("environment.programs.snapshot")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          return yield* withTitles(yield* programs.snapshot);
        }),
      )
      .handle(
        "manage",
        Effect.fn("environment.programs.manage")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          const peer = yield* cliPeer;
          return yield* programs.manage(peer, args.payload);
        }),
      )
      .handle(
        "log",
        Effect.fn("environment.programs.log")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          return yield* withTitles(
            yield* programs
              .log(args.payload)
              .pipe(Effect.catch((cause) => failEnvironmentInternal("program_log_failed", cause))),
          );
        }),
      );
  }),
).pipe(
  Layer.catchCause((cause) =>
    HttpApiBuilder.group(EnvironmentHttpApi, "programs", (handlers) => {
      const unavailable = () => failEnvironmentInternal("internal_error", cause);
      return handlers
        .handle("snapshot", unavailable)
        .handle("computer", unavailable)
        .handle("manage", unavailable)
        .handle("log", unavailable);
    }),
  ),
);
