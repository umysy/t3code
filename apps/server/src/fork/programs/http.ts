import * as Clock from "effect/Clock";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import { isLoopbackPeerRequest } from "../../auth/utils.ts";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import type * as P from "@t3tools/contracts/programs";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import {
  annotateEnvironmentRequest,
  failEnvironmentInternal,
  requireEnvironmentScope,
} from "../../auth/http.ts";
import * as Projects from "../../orchestration-v2/ProjectStore.ts";
import * as Projection from "../../orchestration-v2/ProjectionStore.ts";
import * as Programs from "./ProgramService.ts";

const makeTitles = Effect.gen(function* () {
  const projects = yield* Projects.ProjectStoreV2;
  const threads = yield* Projection.ProjectionStoreV2;
  return Effect.fn("Programs.withTitles")(function* <
    A extends P.ProgramSnapshot | P.ProgramLogResult,
  >(result: A) {
    const projectIds = new Set<ProjectId>();
    const threadIds = new Set<ThreadId>();
    for (const { owner } of "programs" in result ? result.programs : result.entries) {
      if (owner.kind === "unresolved") continue;
      if (owner.projectId) projectIds.add(owner.projectId);
      if (owner.threadId) threadIds.add(owner.threadId);
    }
    if ("programs" in result) {
      for (const p of result.projects) projectIds.add(p.projectId);
      for (const r of result.requests) if (!r.remote) threadIds.add(r.requestedBy);
    } else {
      for (const { actor, action } of result.entries) {
        if (actor.kind === "agent" && !actor.remote) threadIds.add(actor.threadId);
        if (action.kind === "investigation" && action.threadId) threadIds.add(action.threadId);
      }
    }
    const projectNames = new Map<string, string>();
    const threadNames = new Map<string, string>();
    for (const id of projectIds) {
      const project = yield* projects.getShell(id).pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isSome(project)) projectNames.set(id, project.value.title);
    }
    for (const id of threadIds) {
      const thread = yield* threads.getThreadShell(id).pipe(Effect.orElseSucceed(() => null));
      if (thread) threadNames.set(id, thread.title);
    }
    return {
      ...result,
      projectNames: Object.fromEntries(projectNames),
      threadNames: Object.fromEntries(threadNames),
    };
  });
});
export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "programs",
  Effect.fnUntraced(function* (handlers) {
    const programs = yield* Programs.ProgramService;
    const withTitles = yield* makeTitles;
    return handlers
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
          const session = yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
          const request = yield* HttpServerRequest.HttpServerRequest;
          const { socket } = request.source as { socket?: import("node:net").Socket };
          const remaining =
            (session.expiresAt?.epochMilliseconds ?? 0) - (yield* Clock.currentTimeMillis);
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
).pipe(Layer.provide(Layer.merge(Projects.layer, Projection.layer)));
