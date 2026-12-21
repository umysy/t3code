import { CmaMode } from "../cma/cmaMode.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "../../processRunner.ts";
import { CmaUsageReader, cliInvocation } from "../cma/cmaUsageReader.ts";

const Operation = Schema.Literals(["rotation", "switch", "unpin"]);
type Operation = typeof Operation.Type;

export class CmaPoolError extends Schema.TaggedError<CmaPoolError>()("CmaPoolError", {
  operation: Operation,
  accountSwitched: Schema.optionalKey(Schema.Boolean),
  reason: Schema.Literals([
    "disabled",
    "notInstalled",
    "commandFailed",
    "timedOut",
    "invalidOutput",
    "invalidRef",
  ]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    const detail = `codex-multi-auth ${this.operation} failed (${this.reason}).`;
    return this.accountSwitched
      ? detail + " The account was switched and may still be pinned in codex-multi-auth."
      : detail;
  }
}

export class CmaPoolAdapter extends Context.Service<
  CmaPoolAdapter,
  {
    readonly previewRotation?: () => Effect.Effect<{ readonly enabled: boolean }, CmaPoolError>;
    readonly readRotationStatus: () => Effect.Effect<{ readonly enabled: boolean }, CmaPoolError>;
    readonly setRotationEnabled: (enabled: boolean) => Effect.Effect<void, CmaPoolError>;
    readonly switchAccount: (accountRef: string) => Effect.Effect<void, CmaPoolError>;
    readonly pinAccount: (accountRef: string) => Effect.Effect<void, CmaPoolError>;
    readonly unpinAccount: () => Effect.Effect<void, CmaPoolError>;
  }
>()("t3/fork/accountPool/cmaPoolAdapter") {}

const make = Effect.gen(function* () {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const reader = yield* Effect.serviceOption(CmaUsageReader);
  const invocation = yield* cliInvocation;

  const run = Effect.fn("CmaPoolAdapter.run")(function* (
    operation: Operation,
    args: ReadonlyArray<string> = [],
  ) {
    const result = yield* processRunner
      .run({
        command: invocation.command,
        args: [...invocation.prefix, operation, ...args],
        timeout: "15 seconds",
      })
      .pipe(
        Effect.mapError((error) => {
          const missing =
            error._tag === "ProcessSpawnError" &&
            Predicate.hasProperty(error.cause, "code") &&
            error.cause.code === "ENOENT";
          return new CmaPoolError({
            operation,
            reason: missing
              ? "notInstalled"
              : error._tag === "ProcessTimeoutError"
                ? "timedOut"
                : "commandFailed",
          });
        }),
      );
    if (result.timedOut) return yield* new CmaPoolError({ operation, reason: "timedOut" });
    if (result.code !== 0) return yield* new CmaPoolError({ operation, reason: "commandFailed" });
    return result;
  });

  const readRotationStatus = Effect.fn("CmaPoolAdapter.readRotationStatus")(function* () {
    const { stdout, stderr } = yield* run("rotation", ["status"]);
    const output = `${stdout}\n${stderr}`.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
    const status = /^Runtime rotation proxy:\s*(enabled|disabled)\s*$/im.exec(output)?.[1];
    if (!status) return yield* new CmaPoolError({ operation: "rotation", reason: "invalidOutput" });
    return { enabled: status.toLowerCase() === "enabled" };
  });

  const setRotationEnabled = Effect.fn("CmaPoolAdapter.setRotationEnabled")(function* (
    enabled: boolean,
  ) {
    yield* run("rotation", [enabled ? "enable" : "disable"]);
  });

  const pinAccount = Effect.fn("CmaPoolAdapter.pinAccount")(function* (accountRef: string) {
    const ref = Option.isSome(reader)
      ? yield* reader.value
          .resolveAccountRef(accountRef)
          .pipe(
            Effect.mapError(
              (cause) => new CmaPoolError({ operation: "switch", reason: "invalidRef", cause }),
            ),
          )
      : accountRef;
    if (!/^[1-9]\d*$/.test(ref) || !Number.isSafeInteger(Number(ref))) {
      return yield* new CmaPoolError({ operation: "switch", reason: "invalidRef" });
    }
    yield* run("switch", [ref]);
  });

  const unpinAccount = Effect.fn("CmaPoolAdapter.unpinAccount")(function* () {
    yield* run("unpin");
  });

  // CMA best mutates the selected account and accepts no candidate list.
  const switchAccount = Effect.fn("CmaPoolAdapter.switchAccount")(function* (accountRef: string) {
    yield* pinAccount(accountRef);
    yield* unpinAccount().pipe(
      Effect.retry({ times: 1 }),
      Effect.mapError(
        ({ operation, reason }) => new CmaPoolError({ operation, reason, accountSwitched: true }),
      ),
    );
  }, Effect.uninterruptible);

  const mode = Option.getOrUndefined(yield* Effect.serviceOption(CmaMode));
  const guard = <A>(operation: Operation, run: Effect.Effect<A, CmaPoolError>) =>
    mode
      ? mode.cli.withPermits(1)(
          Effect.suspend(() =>
            mode.enabled() ? run : Effect.fail(new CmaPoolError({ operation, reason: "disabled" })),
          ),
        )
      : run;
  return CmaPoolAdapter.of({
    previewRotation: readRotationStatus,
    readRotationStatus: Effect.fn("CmaPoolAdapter.guarded.readRotationStatus")(() =>
      guard("rotation", readRotationStatus()),
    ),
    setRotationEnabled: Effect.fn("CmaPoolAdapter.guarded.setRotationEnabled")((value) =>
      guard("rotation", setRotationEnabled(value)),
    ),
    switchAccount: Effect.fn("CmaPoolAdapter.guarded.switchAccount")((ref) =>
      guard("switch", switchAccount(ref)),
    ),
    pinAccount: Effect.fn("CmaPoolAdapter.guarded.pinAccount")((ref) =>
      guard("switch", pinAccount(ref)),
    ),
    unpinAccount: Effect.fn("CmaPoolAdapter.guarded.unpinAccount")(() =>
      guard("unpin", unpinAccount()),
    ),
  });
});

export const layer = Layer.effect(CmaPoolAdapter, make);
