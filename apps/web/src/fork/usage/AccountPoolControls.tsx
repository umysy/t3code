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
import { useGT } from "gt-react";
import { type ReactNode, useContext, useEffect, useRef } from "react";
import { Badge } from "../../components/ui/badge";
import { SettingsGroup } from "../../components/settings/SettingsGroup";
import { SettingsRow, SettingsSection } from "../../components/settings/settingsLayout";
import { Button } from "../../components/ui/button";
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
  const onOff = (enabled: boolean) => (enabled ? gt`On` : gt`Off`);
  return (
    <SettingsSection title={cmaName}>
      <SettingsGroup>
        <SettingsRow
          title={`${label} · ${onOff(state.enabled)}${
            state.desired === state.enabled ? "" : ` → ${onOff(state.desired)}`
          }`}
          description={
            review || waiting
              ? `${state.enabled ? "Codex" : cmaName} · ${state.account ?? ""}${
                  state.enabled ? "" : ` · ${gt`Rotation proxy`}: ${onOff(state.rotation === true)}`
                }`
              : undefined
          }
          status={
            failure ? (
              <span role="status" className="text-destructive">
                {failure}
              </span>
            ) : waiting ? (
              gt`Waiting for active Codex tasks to finish.`
            ) : review && !state.enabled ? (
              gt`Codex on this device will sign in to this account.`
            ) : undefined
          }
          control={
            readOnly || !pool.canSetMode ? undefined : review || waiting ? (
              <div className="flex flex-wrap gap-2">
                <PoolButton disabled={pending} onPress={() => run("cancel")}>
                  {gt`Cancel`}
                </PoolButton>
                <PoolButton disabled={pending} onPress={() => run(waiting ? "interrupt" : "apply")}>
                  {waiting ? gt`Interrupt tasks and switch now` : gt`Confirm`}
                </PoolButton>
              </div>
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
            )
          }
        />
      </SettingsGroup>
    </SettingsSection>
  );
}

export function useAccountPools(
  accounts: readonly LimitAccount[],
  driverKind: ProviderDriverKind,
  refreshing: boolean,
) {
  const registry = useContext(RegistryContext);
  const pools = useAtomValue(accountPool.view(accounts, driverKind));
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
        <Badge size="sm" variant="success">
          {badges.current ? gt`Current` : gt`Active`}
        </Badge>
      ) : null}
      {badges.pinned ? (
        <Badge size="sm" variant="info">
          {gt`Pinned`}
        </Badge>
      ) : null}
      {badges.excluded ? (
        <Badge size="sm" variant="secondary">
          {gt`Excluded`}
        </Badge>
      ) : null}
      {badges.rateLimited ? (
        <Badge size="sm" variant="warning">
          {gt`Rate-limited`}
        </Badge>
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
    <Button
      type="button"
      size="xs"
      variant="outline"
      disabled={disabled === true}
      onClick={onPress}
    >
      {children}
    </Button>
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
          <div
            key={JSON.stringify([row.environmentId, row.accountKey])}
            className="flex flex-wrap items-center gap-2"
          >
            {pools.size > 1 || rows.length > 1 ? (
              <span className="text-xs text-muted-foreground">
                {rows.some((other) => other !== row && other.environmentId === row.environmentId)
                  ? gt`${{ environment: row.environmentLabel }} · ${{ provider: row.providerLabel }}`
                  : row.environmentLabel}
              </span>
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
          </div>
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
          <div key={pool.environmentId} className="flex flex-wrap items-center gap-2">
            {pools.size > 1 ? (
              <span className="text-xs text-muted-foreground">{pool.label}</span>
            ) : null}
            {pool.hasCma ? (
              <>
                <span className="text-xs text-muted-foreground">{gt`Rotation proxy`}</span>
                <Badge size="sm" variant="secondary">
                  {rotation === true
                    ? gt`On`
                    : rotation === false
                      ? gt`Off`
                      : pool.loading
                        ? gt`Loading…`
                        : gt`Unavailable`}
                </Badge>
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
                <p role="status" className="text-xs text-warning-foreground">
                  {gt`Could not load account rotation settings.`}
                </p>
                <PoolButton
                  onPress={() => accountPool.refresh(registry, pool.environmentId, driverKind)}
                >
                  {gt`Retry`}
                </PoolButton>
              </>
            ) : null}
            {pool.mutationFailed ? (
              <p role="status" className="text-xs text-warning-foreground">
                {gt`Could not update account rotation settings.`}
              </p>
            ) : null}
          </div>
        );
      })}
    </>
  );
}
