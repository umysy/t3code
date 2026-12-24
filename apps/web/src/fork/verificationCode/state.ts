import { useAtomValue } from "@effect/atom-react";
import {
  createEnvironmentUnlockAtoms,
  createVerificationCodeAtoms,
} from "@t3tools/client-runtime/fork/verificationCode";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { shallow } from "zustand/shallow";

import { connectionAtomRuntime } from "~/connection/runtime";
import { authEnvironment } from "~/state/auth";
import { environmentPresentations } from "~/state/presentation";

export const verificationCodeEnvironment = createVerificationCodeAtoms(
  connectionAtomRuntime,
  authEnvironment.accessChanges,
);

export const environmentUnlock = createEnvironmentUnlockAtoms(connectionAtomRuntime);

/** The machines that want a code from this device, with the names the person knows them by. */
const lockedHostsAtom = Atom.make((get) => {
  const next = new Map<EnvironmentId, string>();
  for (const [environmentId, { connection, entry }] of get(
    environmentPresentations.presentationsAtom,
  )) {
    if (connection.locked) next.set(environmentId, entry.target.label);
  }
  const previous = Option.getOrNull(get.self<ReadonlyMap<EnvironmentId, string>>());
  return previous !== null && shallow(previous, next) ? previous : next;
}).pipe(Atom.withLabel("fork:verification-code:locked-hosts"));

export const useLockedHosts = (): ReadonlyMap<EnvironmentId, string> =>
  useAtomValue(lockedHostsAtom);

/** The name of a machine that wants a code from this device, or null. */
export function useLockedHost(environmentId: EnvironmentId | null): string | null {
  const locked = useLockedHosts();
  return environmentId === null ? null : (locked.get(environmentId) ?? null);
}
