import { useAtomValue } from "@effect/atom-react";
import {
  createEnvironmentUnlockAtoms,
  createVerificationCodeAtoms,
} from "@t3tools/client-runtime/fork/verificationCode";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { shallow } from "zustand/shallow";

import { environmentCatalog } from "~/connection/catalog";
import { connectionAtomRuntime } from "~/connection/runtime";
import { authEnvironment } from "~/state/auth";
import { environmentPresentations } from "~/state/presentation";
import { isMemoryWindow } from "../memoryWindow/bridge";

export const verificationCodeEnvironment = createVerificationCodeAtoms(
  connectionAtomRuntime,
  authEnvironment.accessChanges,
);

export const environmentUnlock = createEnvironmentUnlockAtoms(connectionAtomRuntime);

/** A key of an older version could not move to this window, so its machine refuses the new one. */
export const mustPairAgainAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const state = AsyncResult.value(get(environmentCatalog.stateAtom(environmentId)));
    return (
      isMemoryWindow() &&
      Option.isSome(state) &&
      state.value.lastFailure?.failureCause === "dpop_proof_rejected"
    );
  }).pipe(Atom.withLabel(`fork:verification-code:must-pair-again:${environmentId}`)),
);

/** The machines that keep this device out, with the names the person knows them by. */
const lockedHostsAtom = Atom.make((get) => {
  const next = new Map<EnvironmentId, string>();
  for (const [environmentId, { connection, entry }] of get(
    environmentPresentations.presentationsAtom,
  )) {
    if (connection.locked || get(mustPairAgainAtom(environmentId))) {
      next.set(environmentId, entry.target.label);
    }
  }
  const previous = Option.getOrNull(get.self<ReadonlyMap<EnvironmentId, string>>());
  return previous !== null && shallow(previous, next) ? previous : next;
}).pipe(Atom.withLabel("fork:verification-code:locked-hosts"));

export const useLockedHosts = (): ReadonlyMap<EnvironmentId, string> =>
  useAtomValue(lockedHostsAtom);

/** The name of a machine that keeps this device out, or null. */
export function useLockedHost(environmentId: EnvironmentId | null): string | null {
  const locked = useLockedHosts();
  return environmentId === null ? null : (locked.get(environmentId) ?? null);
}
