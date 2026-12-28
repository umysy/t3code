import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import type * as P from "@t3tools/contracts/programs";
import { key, type Dependencies } from "./ports.ts";
import { bounded, details, failure, iso, type Caller } from "./operations.ts";
import { mayKeep } from "./rules.ts";
import type { Sampling } from "./sampling.ts";
import type { History } from "./history.ts";
import { requestKey, type closing } from "./closing.ts";
export function actions(
  store: Dependencies["store"],
  read: Dependencies["store"]["read"],
  sampling: Sampling,
  record: History["record"],
  perform: ReturnType<typeof closing>,
  remember: (id: string, value: P.ProgramKeep) => void,
  serialize: typeof bounded,
  locked: typeof bounded,
) {
  const { lookup, facts, episodes } = sampling;
  return (actor: Caller | null) => {
    const keep = Effect.fn("Programs.keep")(function* (
      input: P.ProgramKeepInput,
    ): Effect.fn.Return<P.ProgramKeep, P.ProgramError> {
      const who = actor;
      if (!who) return yield* failure("not-allowed");
      const p = yield* lookup(input.program);
      if (!p) return yield* failure("not-found");
      const f = yield* facts(p, yield* read);
      const now = yield* Clock.currentTimeMillis;
      if (!mayKeep(who, f, now)) return yield* failure("not-allowed");
      let value: P.ProgramKeep;
      if ("agreeUntil" in input) {
        if (
          who.kind !== "user" ||
          f.keep?.by !== "agent" ||
          f.keep.afterwards !== "close" ||
          f.keep.until !== input.agreeUntil ||
          f.keep.purpose !== input.purpose ||
          !(Date.parse(f.keep.until) > now)
        )
          return yield* failure("not-allowed");
        value = { purpose: f.keep.purpose, until: f.keep.until, afterwards: "close", by: "user" };
      } else {
        // An identical retry after a lost reply must not push the deadline back.
        if (
          who.kind === "agent" &&
          who.remote &&
          f.keep?.remote?.minutes === input.minutes &&
          Date.parse(f.keep.until) > now &&
          f.keep.purpose === input.purpose &&
          f.keep.afterwards === input.afterwards
        )
          return f.keep;
        value = {
          purpose: input.purpose,
          afterwards: input.afterwards,
          until: iso(now + input.minutes * 60000),
          by: who.kind,
          ...(who.kind === "agent" && who.remote
            ? {
                remote: {
                  environmentId: who.remote.environmentId,
                  threadId: who.threadId,
                  minutes: input.minutes,
                },
              }
            : {}),
        };
      }
      yield* record(p, {
        entry: { ...details(p, who, now), action: { kind: "kept", keep: value } },
      });
      remember(key(p.id), value);
      episodes.delete(key(p.id));
      return value;
    }, serialize);
    const close = Effect.fn("Programs.requestClose")(function* (
      input: P.ProgramCloseInput,
    ): Effect.fn.Return<P.ProgramCloseReply, P.ProgramError> {
      if (!actor) return yield* failure("not-allowed");
      const p = yield* bounded(lookup(input.program));
      if (!p) return { kind: "already-ended" };
      if (actor.kind === "agent" && !input.reason) return yield* failure("not-allowed");
      const challenge: { program?: P.Program } | undefined =
        actor.kind === "user" && !input.confirmed ? {} : undefined;
      const result = yield* perform(actor, p, input.reason ?? "Closed by user", { challenge });
      return challenge?.program ? { kind: "confirm", program: challenge.program } : result;
    }, locked);
    const decide = Effect.fn("Programs.decide")(function* (
      input: P.ProgramDecideInput,
    ): Effect.fn.Return<P.ProgramDecideResult, P.ProgramError> {
      if (actor?.kind !== "user") return yield* failure("not-allowed");
      const request = (yield* bounded(read)).requests.get(input.request);
      if (!request) return yield* failure("request-over");
      const p = yield* bounded(lookup(request.program));
      const now = yield* Clock.currentTimeMillis;
      if (!(Date.parse(request.expiresAt) > now) || !p) {
        yield* bounded(store.forgetRequest(request.id));
        if (!p) return { kind: "already-ended" };
        return yield* failure("request-over");
      }
      if (input.approve) return yield* perform(actor, p, request.reason, { request });
      yield* bounded(
        record(p, {
          entry: {
            ...details(p, actor, now),
            action: { kind: "request-declined", request: request.id },
          },
          removeRequest: request.id,
          declined: {
            id: requestKey(request.program, request.requestedBy, request.remote),
            until: now + 3600000,
          },
        }),
      );
      return { kind: "declined" };
    }, locked);
    return { keep, close, decide };
  };
}
