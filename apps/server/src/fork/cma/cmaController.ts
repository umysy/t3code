import * as SecureRandom from "effect/crypto/SecureRandom";
import {
  AccountPoolRpcError,
  type CmaModeInput,
  type CmaState,
} from "@t3tools/contracts/fork/accountPool";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { ProviderInstallationGate } from "../../provider/ProviderInstallationGate.ts";
import { DEFAULT_TIMEOUT } from "../../processRunner.ts";
import { defaultCodex, type CmaMode } from "./cmaMode.ts";

export type ProbeError = NonNullable<CmaState["error"]>;
export interface CmaTarget {
  readonly email: string;
  readonly rotation: boolean;
}
export function controller(
  mode: CmaMode["Service"],
  operations: {
    /** "preview" changes nothing; "apply" may sign Codex in to the target account. */
    readonly probe: (
      enabled: boolean,
      stage: "preview" | "apply",
    ) => Effect.Effect<CmaTarget, ProbeError>;
    readonly busy: Effect.Effect<boolean>;
    readonly gate: ProviderInstallationGate["Service"];
    readonly close: Effect.Effect<void, "failed">;
    readonly clear: Effect.Effect<void>;
    readonly refresh: Effect.Effect<void>;
  },
) {
  const publish = (state: Omit<CmaState, "revision" | "enabled" | "desired">) =>
    SubscriptionRef.set(mode.state, {
      ...state,
      enabled: mode.enabled(),
      desired: state.phase === "idle" ? mode.enabled() : !mode.enabled(),
      revision: SecureRandom.uuidV4Unsafe(),
    });
  const stale = () =>
    new AccountPoolRpcError({
      detail: "CMA state changed. Review the current account and try again.",
    });
  const serial = mode.transitions.withPermits(1);
  const verify = (stage: "preview" | "apply") =>
    mode.cli.withPermits(1)(
      operations.probe(!mode.enabled(), stage).pipe(
        Effect.interruptible,
        Effect.timeout(DEFAULT_TIMEOUT),
        Effect.mapError((error) => (typeof error === "string" ? error : ("unavailable" as const))),
      ),
    );
  const change = Effect.fn("CmaController.change")(
    function* (input: CmaModeInput): Effect.fn.Return<void, AccountPoolRpcError> {
      const previous = yield* SubscriptionRef.get(mode.state);
      if (input.revision !== previous.revision) return yield* stale();
      if (input.action === "cancel") {
        if (previous.phase !== "confirm" && previous.phase !== "waiting") return yield* stale();
        mode.previewIdentity = "";
        return yield* publish({ phase: "idle" });
      }
      if (input.action === "preview") {
        if (previous.phase !== "idle" && previous.phase !== "failed") return yield* stale();
        yield* publish({ phase: "checking" });
        const target = yield* verify("preview").pipe(Effect.result);
        if (target._tag === "Failure")
          return yield* publish({ phase: "failed", error: target.failure });
        mode.previewIdentity = target.success.email;
        return yield* publish({
          phase: "confirm",
          account: target.success.email.slice(0, 1) + "•••@•••",
          rotation: target.success.rotation,
        });
      }
      if (
        input.action === "interrupt"
          ? previous.phase !== "waiting"
          : previous.phase !== "confirm" && previous.phase !== "waiting"
      )
        return yield* stale();
      const busy = input.action === "interrupt" ? Effect.succeed(false) : operations.busy;
      const switchMode = Effect.gen(function* () {
        if (yield* busy) return false;
        yield* publish({ phase: "switching" });
        const confirmed = Effect.fn("CmaController.confirmed")(function* (
          stage: "preview" | "apply",
        ) {
          const target = yield* verify(stage);
          if (mode.previewIdentity !== target.email || target.rotation !== previous.rotation)
            return yield* Effect.fail("conflict" as const);
        });
        yield* confirmed("preview");
        // Open sessions keep running during that check, so a turn may have started.
        return yield* operations.gate.exclusive(
          [defaultCodex],
          Effect.gen(function* () {
            if (yield* busy) return false;
            yield* operations.close;
            yield* confirmed("apply");
            yield* mode.cli
              .withPermits(1)(mode.commit(!previous.enabled))
              .pipe(Effect.mapError(() => "failed" as const));
            yield* operations.clear;
            return true;
          }),
        );
      });
      const result = yield* switchMode.pipe(Effect.result);
      if (result._tag === "Failure")
        return yield* publish({ phase: "failed", error: result.failure });
      if (result.success) {
        mode.previewIdentity = "";
        yield* publish({ phase: "idle" });
        yield* operations.refresh.pipe(Effect.forkIn(mode.scope));
        return;
      }
      yield* publish({
        phase: "waiting",
        ...(previous.account ? { account: previous.account } : {}),
        ...(previous.rotation === undefined ? {} : { rotation: previous.rotation }),
      });
      const { revision } = yield* SubscriptionRef.get(mode.state);
      yield* Stream.merge(
        SubscriptionRef.changes(mode.activity).pipe(Stream.map(() => undefined)),
        SubscriptionRef.changes(mode.state).pipe(Stream.map(() => undefined)),
      ).pipe(
        Stream.filterEffect(() =>
          Effect.gen(function* () {
            return (
              (yield* SubscriptionRef.get(mode.state)).revision !== revision ||
              !(yield* operations.busy)
            );
          }),
        ),
        Stream.runHead,
        Effect.andThen(Effect.suspend(() => change({ action: "apply", revision }))),
        Effect.ignore,
        Effect.forkIn(mode.scope),
      );
    },
    serial,
    Effect.uninterruptible,
  );
  return change;
}
