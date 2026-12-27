import * as SecureRandom from "effect/crypto/SecureRandom";
import { type CmaState } from "@t3tools/contracts/fork/accountPool";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import * as SubscriptionRef from "effect/SubscriptionRef";

export const defaultCodex = ProviderInstanceId.make("codex");
export const wrapper = "codex-multi-auth-codex";

export const makeMode = Effect.fn("CmaMode.make")(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = path.join(stateDir, "fork");
  const filePath = path.join(dir, "cma-enabled.json");
  let enabled =
    (yield* fs.readFileString(filePath).pipe(Effect.orElseSucceed(() => "false"))).trim() ===
    "true";
  const state = yield* SubscriptionRef.make<CmaState>({
    enabled,
    desired: enabled,
    phase: "idle",
    revision: SecureRandom.uuidV4Unsafe(),
  });
  const cli = yield* Semaphore.make(1);
  const transitions = yield* Semaphore.make(1);
  const commit = Effect.fn("CmaMode.commit")(function* (value: boolean) {
    yield* fs.makeDirectory(dir, { recursive: true });
    yield* writeFileStringAtomically({ filePath, contents: String(value) }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
    enabled = value;
  }, Effect.uninterruptible);
  const activity = yield* SubscriptionRef.make(0);
  const scope = yield* Effect.scope;
  return {
    state,
    cli,
    transitions,
    commit,
    /** Completes once a saved "on" has been verified again, or turned off for this run. */
    startupCheck: Effect.void as Effect.Effect<void>,
    rejectStartup: (error: NonNullable<CmaState["error"]>) =>
      SubscriptionRef.update(state, (current) => {
        enabled = false;
        return { ...current, enabled: false, phase: "failed" as const, error };
      }),
    enabled: () => enabled,
    activity,
    scope,
    previewIdentity: "",
  };
});
export class CmaMode extends Context.Service<
  CmaMode,
  Effect.Success<ReturnType<typeof makeMode>>
>()("t3/fork/cma/cmaMode") {}
export class CmaRoute extends Context.Reference<boolean>("t3/fork/CmaRoute", {
  defaultValue: () => false,
}) {}
