import { useAtomValue } from "@effect/atom-react";
import {
  connectionCatalogDisplayUrl,
  hasRelayRoute,
  type EnvironmentPresentation as BaseEnvironmentPresentation,
} from "@t3tools/client-runtime/connection";
import type { ComposerEnvironmentCandidate } from "@t3tools/client-runtime/composerThreadItems";
import { type EnvironmentId, resolveEnvironmentMachineKind } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { environmentPresentations } from "./presentation";

const EMPTY_PRESENTATIONS_ATOM = Atom.make<ReadonlyMap<EnvironmentId, BaseEnvironmentPresentation>>(
  new Map(),
).pipe(Atom.withLabel("mobile-environments:presentations:empty"));
const EMPTY_MENTIONABLE_ENVIRONMENTS: ReadonlyArray<ComposerEnvironmentCandidate> = [];

export interface EnvironmentPresentation extends BaseEnvironmentPresentation {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly displayUrl: string | null;
  readonly relayManaged: boolean;
  readonly pinned: boolean;
}

export function projectEnvironmentPresentation(
  environmentId: EnvironmentId,
  presentation: BaseEnvironmentPresentation,
): EnvironmentPresentation {
  return {
    ...presentation,
    environmentId,
    label: presentation.entry.target.label,
    displayUrl: connectionCatalogDisplayUrl(presentation.entry),
    relayManaged: hasRelayRoute(presentation.entry),
    pinned: presentation.entry.pinned === true,
  };
}

export function useEnvironments() {
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const networkStatus = useAtomValue(environmentCatalog.networkStatusValueAtom);
  const presentationById = useAtomValue(environmentPresentations.presentationsAtom);

  const environments = [...presentationById.entries()].map(([environmentId, presentation]) =>
    projectEnvironmentPresentation(environmentId, presentation),
  );

  return {
    isReady: catalog.isReady,
    networkStatus,
    environments,
    presentationById,
  };
}

/** The user's machines as `@` mention candidates, drawn with their machine kind. */
export function useMentionableEnvironments(
  enabled = true,
): ReadonlyArray<ComposerEnvironmentCandidate> {
  const presentationById = useAtomValue(
    enabled ? environmentPresentations.presentationsAtom : EMPTY_PRESENTATIONS_ATOM,
  );
  if (!enabled || presentationById.size === 0) return EMPTY_MENTIONABLE_ENVIRONMENTS;
  return [...presentationById.entries()].map(([environmentId, presentation]) => ({
    environmentId,
    label: presentation.entry.target.label,
    machine: resolveEnvironmentMachineKind(presentation.serverConfig),
  }));
}
