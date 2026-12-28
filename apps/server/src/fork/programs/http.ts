import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import * as ProcessRunner from "../../processRunner.ts";
import type { CliPeer } from "./ports.ts";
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
// Recovery must not load the process inspector that may have crashed the server.
export const recoveryUser = Effect.fn("Factory.recoveryUser")(
  function* (peer: CliPeer) {
    const jobs = (yield* AgentScope).windowsJobs;
    if (!jobs || (yield* HostProcess.Platform) !== "win32") return false;
    const runner = yield* ProcessRunner.make();
    const command = windowsSystem32Path(yield* HostProcess.Environment, "netstat.exe");
    const host = peer.ipv6 ? "[::1]" : "127.0.0.1";
    const owner = Effect.gen(function* () {
      const output = yield* runner.run({
        command,
        args: ["-ano", "-p", peer.ipv6 ? "tcpv6" : "tcp"],
        timeout: "5 seconds",
      });
      if (output.code !== 0 || output.stdoutTruncated) return null;
      const rows = output.stdout
        .split("\n")
        .map((line) => line.trim().split(/\s+/))
        .filter(
          ([protocol, local, remote]) =>
            protocol === "TCP" &&
            local === host + ":" + peer.clientPort &&
            remote === host + ":" + peer.serverPort,
        );
      return rows.length === 1 ? Number(rows[0]?.[4]) : null;
    });
    const pid = yield* owner;
    if (!pid || jobs().some((job) => !job.pids || job.pids.includes(pid))) return false;
    return (yield* owner) === pid && jobs().every((job) => job.pids && !job.pids.includes(pid));
  },
  Effect.catchCause(() => Effect.succeed(false)),
);

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "programs",
  Effect.fnUntraced(function* (handlers) {
    const programs = yield* Programs.ProgramService;
    const { withTitles } = programs;
    const context =
      yield* Effect.context<
        Effect.Services<ReturnType<typeof onComputer> | ReturnType<typeof recoveryUser>>
      >();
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
        "switchFactory",
        Effect.fn("environment.programs.switch")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          const peer = yield* cliPeer;
          if (!peer) return "denied" as const;
          const user =
            (yield* programs.snapshot).coverage === "off"
              ? yield* recoveryUser(peer).pipe(Effect.provide(context))
              : (yield* programs.identify(peer)).kind === "user";
          if (!user) return "denied" as const;
          return yield* programs.switchFactory({ kind: "user" }, args.payload.enabled).pipe(
            Effect.as("ok" as const),
            Effect.catchCause(() => Effect.succeed("failed" as const)),
          );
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
        .handle("switchFactory", unavailable)
        .handle("log", unavailable);
    }),
  ),
);
