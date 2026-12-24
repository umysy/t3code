import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";

import { createRuntimeCommand } from "../../state/runtime.ts";
import { EnvironmentUnlock } from "./EnvironmentUnlock.ts";
import { VerificationPasses } from "./VerificationPasses.ts";

const readLock = (environmentId: EnvironmentId) =>
  Effect.flatMap(EnvironmentUnlock, (unlock) => unlock.lock(environmentId));

/** What a lock screen reads and runs. */
export function createEnvironmentUnlockAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentUnlock | VerificationPasses | R, E>,
) {
  return {
    /** Read again on every visit, as the host decides when this device may try again. */
    lock: Atom.family((environmentId: EnvironmentId) =>
      runtime
        .atom(readLock(environmentId))
        .pipe(Atom.setIdleTTL(0), Atom.withLabel(`fork:verification-code:lock:${environmentId}`)),
    ),
    checkLock: createRuntimeCommand(runtime, {
      label: "fork:verification-code:check-lock",
      execute: readLock,
    }),
    /** Tells an unlocked environment from one that never asked for a code. */
    holdsPass: runtime.atom(
      Effect.map(
        VerificationPasses,
        (passes) => (environmentId: EnvironmentId) => passes.current(environmentId) !== undefined,
      ),
    ),
    unlock: createRuntimeCommand(runtime, {
      label: "fork:verification-code:unlock",
      execute: (input: { readonly environmentId: EnvironmentId; readonly code: string }) =>
        Effect.flatMap(EnvironmentUnlock, (unlock) =>
          unlock.unlock(input.environmentId, input.code),
        ),
    }),
  };
}
