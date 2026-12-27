import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  createAccountPoolEnvironment,
  type AccountPoolView,
} from "@t3tools/client-runtime/fork/accountPool";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { type CmaModeInput } from "@t3tools/contracts/fork/accountPool";
import { getAccountPoolBadges, type AccountPoolRow } from "@t3tools/shared/fork/usageAccountMatrix";
import type { LimitAccount } from "@t3tools/shared/usageLimits";
import { useGT } from "gt-react-native";
import { type ReactNode, useContext, useEffect, useMemo, useRef } from "react";
import { Pressable, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { connectionAtomRuntime } from "../../connection/runtime";

const accountPool = createAccountPoolEnvironment(connectionAtomRuntime);

const cmaName = "Codex Multi-Auth";
const codex = ProviderDriverKind.make("codex");
export function CmaSettings({
  environmentId,
  label,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const pool = useAtomValue(accountPool.environment(environmentId)).get(environmentId);
  const state = pool?.state?.cma;
  if (!pool || !state) return null;
  const run = (action: CmaModeInput["action"]) =>
    void accountPool.mutate(registry, environmentId, codex, {
      kind: "mode",
      input: { action, revision: state.revision },
    });
  const pending = !!pool.pending || pool.loading || pool.loadFailed;
  const waiting = state.phase === "waiting";
  const review = state.phase === "confirm";
  const failure =
    state.error === "login"
      ? gt`Sign in to Codex and verify the selected account.`
      : state.error === "route"
        ? gt`Check the Codex binary, home and proxy settings.`
        : state.error === "conflict"
          ? gt`The accounts or rotation settings do not match. Review them before switching.`
          : state.error === "unavailable"
            ? gt`Check the Codex and CMA installations and permissions.`
            : state.error || pool.mutationFailed || pool.loadFailed
              ? gt`Switch failed. Check the current mode and try again.`
              : undefined;
  return (
    <View className="gap-2 p-4">
      <Text className="text-base text-foreground">
        {cmaName} · {label} · {state.enabled ? gt`On` : gt`Off`}
        {state.desired !== state.enabled ? ` → ${state.desired ? gt`On` : gt`Off`}` : null}
      </Text>
      {failure ? <Text className="text-sm text-warning-foreground">{failure}</Text> : null}
      {review || waiting ? (
        <Text className="text-sm text-foreground-muted">
          {state.enabled ? "Codex" : cmaName} · {state.account}
          {!state.enabled ? ` · ${gt`Rotation proxy`}: ${state.rotation ? gt`On` : gt`Off`}` : ""}
        </Text>
      ) : null}
      {waiting ? (
        <Text className="text-sm text-foreground-muted">{gt`Waiting for active Codex tasks to finish.`}</Text>
      ) : null}
      {review && !state.enabled ? (
        <Text className="text-sm text-foreground-muted">{gt`Codex on this device will sign in to this account.`}</Text>
      ) : null}
      {!readOnly && pool.canSetMode ? (
        <View className="flex-row flex-wrap gap-2">
          {review || waiting ? (
            <>
              <PoolButton disabled={pending} onPress={() => run("cancel")}>{gt`Cancel`}</PoolButton>
              <PoolButton disabled={pending} onPress={() => run(waiting ? "interrupt" : "apply")}>
                {waiting ? gt`Interrupt tasks and switch now` : gt`Confirm`}
              </PoolButton>
            </>
          ) : (
            <PoolButton
              disabled={pending || state.phase === "switching" || state.phase === "checking"}
              onPress={() => run("preview")}
            >
              {state.phase === "checking" || state.phase === "switching"
                ? gt`Loading…`
                : state.enabled
                  ? gt`Disable`
                  : gt`Enable`}
            </PoolButton>
          )}
        </View>
      ) : null}
    </View>
  );
}

export function useAccountPools(
  accounts: readonly LimitAccount[],
  driverKind: ProviderDriverKind,
  refreshing: boolean,
) {
  const registry = useContext(RegistryContext);
  const view = useMemo(() => accountPool.view(accounts, driverKind), [accounts, driverKind]);
  const pools = useAtomValue(view);
  const wasRefreshing = useRef(refreshing);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- rereads pool state when the external quota refresh completes
  useEffect(() => {
    if (wasRefreshing.current && !refreshing) {
      for (const environmentId of pools.keys())
        accountPool.refresh(registry, environmentId, driverKind);
    }
    wasRefreshing.current = refreshing;
  }, [driverKind, pools, refreshing, registry]);
  return pools;
}

export function AccountPoolBadges({
  rows,
  current,
}: {
  readonly rows: readonly AccountPoolRow[];
  readonly current: boolean | undefined;
}) {
  const gt = useGT();
  const badges = getAccountPoolBadges(rows, current);
  return (
    <>
      {badges.current || badges.active ? (
        <Text className="rounded-full bg-subtle-strong px-2 py-0.5 text-xs font-t3-medium text-foreground">
          {badges.current ? gt`Current` : gt`Active`}
        </Text>
      ) : null}
      {badges.pinned ? (
        <Text className="rounded-full bg-subtle px-2 py-0.5 text-xs font-t3-medium text-foreground-muted">
          {gt`Pinned`}
        </Text>
      ) : null}
      {badges.excluded ? (
        <Text className="rounded-full bg-subtle px-2 py-0.5 text-xs font-t3-medium text-foreground-muted">
          {gt`Excluded`}
        </Text>
      ) : null}
      {badges.rateLimited ? (
        <Text className="rounded-full border border-warning-border bg-warning px-2 py-0.5 text-xs font-t3-medium text-warning-foreground">
          {gt`Rate-limited`}
        </Text>
      ) : null}
    </>
  );
}

function PoolButton({
  children,
  disabled,
  onPress,
}: {
  readonly children: ReactNode;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: disabled === true }}
      disabled={disabled}
      onPress={onPress}
      className="min-h-10 justify-center rounded-full bg-subtle px-3 active:opacity-60 disabled:opacity-50"
    >
      <Text className="text-xs font-t3-medium text-foreground">{children}</Text>
    </Pressable>
  );
}

export function AccountPoolActions({
  rows,
  pools,
  driverKind,
}: {
  readonly rows: readonly AccountPoolRow[];
  readonly pools: ReadonlyMap<EnvironmentId, AccountPoolView>;
  readonly driverKind: ProviderDriverKind;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  return (
    <>
      {rows.map((row) => {
        const pool = pools.get(row.environmentId);
        if (!pool) return null;
        const canPin = row.pinned ? pool.canUnpin : pool.canPin && row.enabled;
        if (!canPin && !pool.canExclude) return null;
        const disabled = pool.pending !== null || pool.loading || pool.loadFailed;
        const pending =
          pool.pending && "accountKey" in pool.pending && pool.pending.accountKey === row.accountKey
            ? pool.pending.kind
            : null;
        return (
          <View
            key={JSON.stringify([row.environmentId, row.accountKey])}
            className="flex-row flex-wrap items-center gap-2"
          >
            {pools.size > 1 || rows.length > 1 ? (
              <Text className="text-xs text-foreground-muted">
                {rows.some((other) => other !== row && other.environmentId === row.environmentId)
                  ? gt`${{ environment: row.environmentLabel }} · ${{ provider: row.providerLabel }}`
                  : row.environmentLabel}
              </Text>
            ) : null}
            {canPin ? (
              <PoolButton
                disabled={disabled}
                onPress={() =>
                  void accountPool.mutate(registry, row.environmentId, driverKind, {
                    kind: row.pinned ? "unpin" : "pin",
                    accountKey: row.accountKey,
                  })
                }
              >
                {pending === "pin" || pending === "unpin"
                  ? gt`Updating…`
                  : row.pinned
                    ? gt`Unpin`
                    : gt`Pin`}
              </PoolButton>
            ) : null}
            {pool.canExclude ? (
              <PoolButton
                disabled={disabled}
                onPress={() =>
                  void accountPool.mutate(registry, row.environmentId, driverKind, {
                    kind: "exclude",
                    accountKey: row.accountKey,
                    excluded: !row.excluded,
                  })
                }
              >
                {pending === "exclude"
                  ? gt`Updating…`
                  : row.excluded
                    ? gt`Include in auto-rotation`
                    : gt`Exclude from auto-rotation`}
              </PoolButton>
            ) : null}
          </View>
        );
      })}
    </>
  );
}

export function AccountPoolToolbar({
  pools,
  driverKind,
}: {
  readonly pools: ReadonlyMap<EnvironmentId, AccountPoolView>;
  readonly driverKind: ProviderDriverKind;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  return (
    <>
      {[...pools.values()].map((pool) => {
        if (!pool.hasCma && !pool.loadFailed && !pool.mutationFailed) return null;
        const rotation = pool.state?.cmaRotationEnabled;
        return (
          <View key={pool.environmentId} className="flex-row flex-wrap items-center gap-2">
            {pools.size > 1 ? (
              <Text className="text-xs text-foreground-muted">{pool.label}</Text>
            ) : null}
            {pool.hasCma ? (
              <>
                <Text className="text-xs text-foreground-muted">{gt`Rotation proxy`}</Text>
                <Text className="rounded-full bg-subtle px-2 py-0.5 text-xs font-t3-medium text-foreground-muted">
                  {rotation === true
                    ? gt`On`
                    : rotation === false
                      ? gt`Off`
                      : pool.loading
                        ? gt`Loading…`
                        : gt`Unavailable`}
                </Text>
                {typeof rotation === "boolean" && pool.canSetRotation ? (
                  <PoolButton
                    disabled={pool.pending !== null || pool.loading || pool.loadFailed}
                    onPress={() =>
                      void accountPool.mutate(registry, pool.environmentId, driverKind, {
                        kind: "rotation",
                        enabled: !rotation,
                      })
                    }
                  >
                    {pool.pending?.kind === "rotation"
                      ? gt`Updating…`
                      : rotation
                        ? gt`Turn off`
                        : gt`Turn on`}
                  </PoolButton>
                ) : null}
              </>
            ) : null}
            {pool.loadFailed ? (
              <>
                <Text accessibilityRole="alert" className="text-xs text-warning-foreground">
                  {gt`Could not load account rotation settings.`}
                </Text>
                <PoolButton
                  onPress={() => accountPool.refresh(registry, pool.environmentId, driverKind)}
                >
                  {gt`Retry`}
                </PoolButton>
              </>
            ) : null}
            {pool.mutationFailed ? (
              <Text accessibilityRole="alert" className="text-xs text-warning-foreground">
                {gt`Could not update account rotation settings.`}
              </Text>
            ) : null}
          </View>
        );
      })}
    </>
  );
}
