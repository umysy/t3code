import { WS_METHODS } from "@t3tools/contracts/rpc";
import { type AccountPoolState, type CmaModeInput } from "@t3tools/contracts/fork/accountPool";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { getAccountPoolEnvironments } from "@t3tools/shared/fork/usageAccountMatrix";
import type { LimitAccountPoolTarget } from "@t3tools/shared/fork/cmaUsage";
import type { LimitAccount } from "@t3tools/shared/usageLimits";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { isUnknownRequestTag } from "../state/server.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createGuardedEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
  runAtomCommand,
} from "../state/runtime.ts";

type AccountKey = LimitAccountPoolTarget["accountKey"];
type AccountPoolAction =
  | { readonly kind: "pin"; readonly accountKey: AccountKey }
  | { readonly kind: "unpin"; readonly accountKey: AccountKey }
  | { readonly kind: "exclude"; readonly accountKey: AccountKey; readonly excluded: boolean }
  | { readonly kind: "mode"; readonly input: CmaModeInput }
  | { readonly kind: "rotation"; readonly enabled: boolean };

export interface AccountPoolView {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly hasCma: boolean;
  readonly state: AccountPoolState | undefined;
  readonly loading: boolean;
  readonly loadFailed: boolean;
  readonly mutationFailed: boolean;
  readonly pending: AccountPoolAction | null;
  readonly canPin: boolean;
  readonly canUnpin: boolean;
  readonly canExclude: boolean;
  readonly canSetMode: boolean;
  readonly canSetRotation: boolean;
}

export function createAccountPoolEnvironment<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const getState = createGuardedEnvironmentRpcQueryAtomFamily(runtime, {
    label: "fork:account-pool:state",
    tag: WS_METHODS.forkAccountPoolGetState,
  });
  const changes = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "fork:account-pool:changes",
    tag: WS_METHODS.forkAccountPoolSubscribe,
    idleTtlMs: 0,
  });
  const pin = createEnvironmentRpcCommand(runtime, {
    label: "fork:account-pool:pin",
    tag: WS_METHODS.forkAccountPoolPin,
  });
  const unpin = createEnvironmentRpcCommand(runtime, {
    label: "fork:account-pool:unpin",
    tag: WS_METHODS.forkAccountPoolUnpin,
  });
  const setExcluded = createEnvironmentRpcCommand(runtime, {
    label: "fork:account-pool:exclude",
    tag: WS_METHODS.forkAccountPoolSetExcluded,
  });
  const setMode = createEnvironmentRpcCommand(runtime, {
    label: "fork:account-pool:mode",
    tag: WS_METHODS.forkAccountPoolSetCmaMode,
  });
  const setRotation = createEnvironmentRpcCommand(runtime, {
    label: "fork:account-pool:rotation",
    tag: WS_METHODS.forkAccountPoolSetCmaRotation,
  });
  const actionAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.family((driverKind: ProviderDriverKind) =>
      Atom.make<{ pending: AccountPoolAction | null; failed: boolean }>({
        pending: null,
        failed: false,
      }).pipe(Atom.withLabel(`fork:account-pool:action:${environmentId}:${driverKind}`)),
    ),
  );
  const query = Atom.family((environmentId: EnvironmentId) =>
    Atom.family((driverKind: ProviderDriverKind) =>
      getState.query({ environmentId, input: { driverKind } }),
    ),
  );
  const liveQuery = Atom.family((environmentId: EnvironmentId) =>
    Atom.family((driverKind: ProviderDriverKind) =>
      query(environmentId)(driverKind).pipe(
        Atom.makeRefreshOnSignal(changes({ environmentId, input: {} })),
      ),
    ),
  );

  const viewByKey = Atom.family((key: string) => {
    const [driverKind, entries] = JSON.parse(key) as [
      ProviderDriverKind,
      Array<[EnvironmentId, { readonly label: string; readonly hasCma: boolean }]>,
    ];
    return Atom.make((get) => {
      const pools = new Map<EnvironmentId, AccountPoolView>();
      for (const [environmentId, { label, hasCma }] of entries) {
        if (!get(getState.permissionAtom(environmentId))) continue;
        // Older hosts advertise no pool capability. Probe with the read before subscribing.
        const result = get(query(environmentId)(driverKind));
        if (AsyncResult.isFailure(result) && isUnknownRequestTag(result.cause)) continue;
        if (Option.isSome(AsyncResult.value(result))) get(liveQuery(environmentId)(driverKind));
        const { pending, failed } = get(actionAtom(environmentId)(driverKind));
        pools.set(environmentId, {
          environmentId,
          label,
          hasCma,
          state: Option.getOrUndefined(AsyncResult.value(result)),
          loading: result.waiting || result._tag === "Initial",
          loadFailed: result._tag === "Failure" && !result.waiting,
          mutationFailed: failed,
          pending,
          canPin: get(pin.permissionAtom(environmentId)),
          canUnpin: get(unpin.permissionAtom(environmentId)),
          canExclude: get(setExcluded.permissionAtom(environmentId)),
          canSetMode: get(setMode.permissionAtom(environmentId)),
          canSetRotation: get(setRotation.permissionAtom(environmentId)),
        });
      }
      return pools;
    });
  });

  return {
    environment(environmentId: EnvironmentId) {
      return viewByKey(JSON.stringify(["codex", [[environmentId, { label: "", hasCma: false }]]]));
    },
    view(accounts: readonly LimitAccount[], driverKind: ProviderDriverKind) {
      const environments = getAccountPoolEnvironments(accounts);
      return viewByKey(JSON.stringify([driverKind, [...environments.entries()]]));
    },
    refresh(
      registry: AtomRegistry.AtomRegistry,
      environmentId: EnvironmentId,
      driverKind: ProviderDriverKind,
    ) {
      if (registry.get(getState.permissionAtom(environmentId))) {
        registry.refresh(query(environmentId)(driverKind));
      }
    },
    async mutate(
      registry: AtomRegistry.AtomRegistry,
      environmentId: EnvironmentId,
      driverKind: ProviderDriverKind,
      action: AccountPoolAction,
    ) {
      const status = actionAtom(environmentId)(driverKind);
      const stateQuery = query(environmentId)(driverKind);
      const current = registry.get(stateQuery);
      if (registry.get(status).pending || current.waiting || !AsyncResult.isSuccess(current))
        return;
      const unmount = registry.mount(status);
      registry.set(status, { pending: action, failed: false });
      const options = { reportFailure: false };
      const result = await (action.kind === "mode"
        ? runAtomCommand(registry, setMode, { environmentId, input: action.input }, options)
        : action.kind === "pin"
          ? runAtomCommand(
              registry,
              pin,
              { environmentId, input: { driverKind, accountKey: action.accountKey } },
              options,
            )
          : action.kind === "unpin"
            ? runAtomCommand(
                registry,
                unpin,
                { environmentId, input: { driverKind, expectedAccountKey: action.accountKey } },
                options,
              )
            : action.kind === "exclude"
              ? runAtomCommand(
                  registry,
                  setExcluded,
                  {
                    environmentId,
                    input: { driverKind, accountKey: action.accountKey, excluded: action.excluded },
                  },
                  options,
                )
              : runAtomCommand(
                  registry,
                  setRotation,
                  { environmentId, input: { enabled: action.enabled } },
                  options,
                ));
      registry.refresh(stateQuery);
      registry.set(status, { pending: null, failed: result._tag === "Failure" });
      unmount();
    },
  };
}
