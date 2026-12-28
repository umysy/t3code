import { providerClients } from "@t3tools/client-runtime/provider-clients";
import {
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
  type LimitAccount,
  type LimitPresentations,
} from "@t3tools/shared/usageLimits";
import { collectExternalUsageLinks } from "@t3tools/shared/usageLimitsCopy";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView as ProviderList } from "react-native";
import { ProviderIcon } from "../../components/ProviderIcon";
import { AppText as Text } from "../../components/ui/AppText";
import {
  groupAccountsByProvider,
  usesAccountMatrix,
} from "@t3tools/shared/fork/usageAccountMatrix";

export function useProviderLimits(selected: LimitPresentations, now: number) {
  const gt = useGT();
  const accounts = collectLimitAccounts(selected);
  const matrixAccounts = accounts.filter((account) => usesAccountMatrix(account.driver));
  // The account matrix replaces the pooled bars of the providers it covers.
  const pools = collectLimitPools(
    accounts.filter((account) => !usesAccountMatrix(account.driver)),
    now,
  );
  const groups = groupAccountsByProvider(matrixAccounts, now);
  const [selectedDriver, selectDriver] = useState<LimitAccount["driver"] | null>(null);
  const drivers = [
    ...new Set([...groups.map((group) => group.driver), ...pools.map((pool) => pool.driver)]),
  ].sort((a, b) =>
    (providerClients.get(a)?.label ?? a).localeCompare(providerClients.get(b)?.label ?? b),
  );
  const activeDriver = selectedDriver && drivers.includes(selectedDriver) ? selectedDriver : null;
  const quotaSources = collectHttpQuotaSources(selected);
  const m = useMessages();
  const externalLinks = collectExternalUsageLinks(selected, m);
  // The upstream collector retains the freshest source's account objects, even for merged hubs.
  const owner = new Map<object, LimitAccount["driver"]>();
  if (activeDriver) {
    for (const { serverConfig } of selected.values()) {
      if (!serverConfig) continue;
      const driversById = new Map<string, LimitAccount["driver"]>(
        serverConfig.providers.map((provider) => [provider.instanceId, provider.driver]),
      );
      for (const source of serverConfig.usageLimitSources ?? []) {
        for (const account of source.quotaAccounts ?? []) {
          const driver = account.providerInstanceId && driversById.get(account.providerInstanceId);
          if (driver) owner.set(account, driver);
        }
      }
    }
  }
  const visibleQuotaSources = activeDriver
    ? quotaSources.flatMap((source) => {
        const quotaAccounts = source.quotaAccounts?.filter(
          (account) => owner.get(account) === activeDriver,
        );
        return quotaAccounts?.length ? [{ ...source, quotaAccounts }] : [];
      })
    : quotaSources;
  const visibleLinks = activeDriver
    ? externalLinks.filter((link) => link.driver === activeDriver)
    : externalLinks;

  return {
    selector:
      drivers.length > 1 ? (
        <ProviderList
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{ gap: 8 }}
        >
          {[null, ...drivers].map((driver) => {
            const active = driver === activeDriver;
            const count = driver
              ? (groups.find((group) => group.driver === driver)?.accounts.length ??
                pools.find((pool) => pool.driver === driver)?.accounts.length)
              : undefined;
            return (
              <Pressable
                key={driver ?? "all"}
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                onPress={() => selectDriver(driver)}
                className={`min-h-11 flex-row items-center gap-2 rounded-full border px-3 active:opacity-70 ${active ? "border-accent bg-accent/10" : "border-border-subtle bg-grouped-card"}`}
              >
                {driver ? <ProviderIcon provider={driver} size={16} /> : null}
                <Text className="text-sm font-t3-medium text-foreground">
                  {driver ? (providerClients.get(driver)?.label ?? driver) : gt`All providers`}
                </Text>
                {count !== undefined ? (
                  <Text className="text-xs tabular-nums text-foreground-muted">{count}</Text>
                ) : null}
              </Pressable>
            );
          })}
        </ProviderList>
      ) : null,
    pools: activeDriver ? pools.filter((pool) => pool.driver === activeDriver) : pools,
    groups: activeDriver ? groups.filter((group) => group.driver === activeDriver) : groups,
    matrixAccounts: activeDriver
      ? matrixAccounts.filter((account) => account.driver === activeDriver)
      : matrixAccounts,
    visibleLinks,
    visibleQuotaSources,
  };
}
