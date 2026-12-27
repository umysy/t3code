import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { LimitAccount } from "../usageLimits.ts";
import type { UsageLimitSourceSnapshot } from "@t3tools/contracts/providerUsageLimits";

export interface CmaLimitAccountMetadata {
  readonly enabled: boolean;
  readonly current: boolean | undefined;
  readonly subscription: UsageLimitSourceSnapshot["accounts"][number]["subscription"];
  readonly sourceKind: UsageLimitSourceSnapshot["kind"] | undefined;
  readonly sourceCheckedAt?: UsageLimitSourceSnapshot["checkedAt"];
  readonly sourceError: string | undefined;
  readonly workspaceId?: string | undefined;
  readonly cmaAccountId?: string | undefined;
  readonly reportKeys?: readonly string[];
}

export type CmaLimitAccount = CmaLimitAccountMetadata;

export function mergeCmaAccountMetadata(
  previous: CmaLimitAccountMetadata,
  next: CmaLimitAccountMetadata,
  winner: CmaLimitAccountMetadata,
): CmaLimitAccountMetadata {
  const workspaceId = winner.workspaceId ?? previous.workspaceId ?? next.workspaceId;
  const cmaAccountId = winner.cmaAccountId ?? previous.cmaAccountId ?? next.cmaAccountId;
  return {
    enabled: winner.enabled,
    current: winner.current ?? previous.current ?? next.current,
    subscription: winner.subscription ?? previous.subscription ?? next.subscription,
    sourceKind: winner.sourceKind ?? previous.sourceKind ?? next.sourceKind,
    ...((winner.sourceCheckedAt ?? previous.sourceCheckedAt ?? next.sourceCheckedAt)
      ? {
          sourceCheckedAt:
            winner.sourceCheckedAt ?? previous.sourceCheckedAt ?? next.sourceCheckedAt,
        }
      : {}),
    sourceError:
      winner.sourceError ??
      (winner.sourceKind === "cma" ? undefined : (previous.sourceError ?? next.sourceError)),
    ...(workspaceId ? { workspaceId } : {}),
    ...(cmaAccountId ? { cmaAccountId } : {}),
  };
}

export function isCmaSource(source: UsageLimitSourceSnapshot): boolean {
  return source.kind === "cma";
}

function isCmaAccount(account: Pick<CmaLimitAccountMetadata, "sourceKind">): boolean {
  return account.sourceKind === "cma";
}

export function selectCmaUsageAccounts<T extends Pick<CmaLimitAccountMetadata, "sourceKind">>(
  accounts: readonly T[],
): readonly T[] {
  return accounts.filter(isCmaAccount);
}

export interface LimitAccountOrigin {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly sourceKind: "native" | "hub";
  readonly instanceId?: ProviderInstanceId | undefined;
  readonly sourceId?: UsageLimitSourceSnapshot["id"] | undefined;
  readonly sourceLabel?: string | undefined;
  readonly sourceAccountId?: string | undefined;
}

export interface LimitAccountPoolTarget {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly providerLabel: string;
  readonly accountKey: `cma:${string}` | `instance:${string}`;
}

function originKey(origin: LimitAccountOrigin): string {
  return origin.sourceKind === "native"
    ? `native:${origin.environmentId}:${origin.instanceId ?? ""}`
    : `hub:${origin.environmentId}:${origin.sourceId ?? ""}:${origin.sourceAccountId ?? ""}`;
}

export function mergeLimitAccountOrigins(
  ...lists: ReadonlyArray<readonly LimitAccountOrigin[] | undefined>
): readonly LimitAccountOrigin[] {
  const seen = new Set<string>();
  const merged: LimitAccountOrigin[] = [];
  for (const list of lists) {
    if (!list) continue;
    for (const origin of list) {
      const key = originKey(origin);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(origin);
    }
  }
  return merged;
}

export function formatAccountOrigins(
  account: Pick<LimitAccount, "origins" | "environments" | "sourceLabel">,
): string | null {
  const origins = account.origins;
  if (origins && origins.length > 0) {
    const byEnv = new Map<
      EnvironmentId,
      {
        readonly label: string;
        hasNative: boolean;
        readonly hubLabels: string[];
      }
    >();
    for (const origin of origins) {
      let entry = byEnv.get(origin.environmentId);
      if (!entry) {
        entry = { label: origin.environmentLabel, hasNative: false, hubLabels: [] };
        byEnv.set(origin.environmentId, entry);
      }
      if (origin.sourceKind === "native") {
        entry.hasNative = true;
      } else if (origin.sourceLabel && !entry.hubLabels.includes(origin.sourceLabel)) {
        entry.hubLabels.push(origin.sourceLabel);
      }
    }
    if (byEnv.size === 1) {
      const only = [...byEnv.values()][0]!;
      if (only.hasNative) return only.label;
      if (only.hubLabels.length > 0) {
        // Preserve multi-environment hub labels (e.g. "Desktop · CMA") when present in sourceLabel.
        if (
          account.sourceLabel &&
          account.sourceLabel.includes(only.label) &&
          only.hubLabels.every((hubLabel) => account.sourceLabel!.includes(hubLabel))
        ) {
          return account.sourceLabel;
        }
        return only.hubLabels.join(", ");
      }
      return only.label;
    }
    const parts: string[] = [];
    for (const entry of byEnv.values()) {
      if (entry.hasNative) {
        parts.push(entry.label);
      } else if (entry.hubLabels.length > 0) {
        parts.push(`${entry.label} · ${entry.hubLabels.join(" / ")}`);
      } else {
        parts.push(entry.label);
      }
    }
    return parts.length > 0 ? parts.join(", ") : null;
  }
  if (account.environments.length > 0) {
    const envLabels = account.environments.map((environment) => environment.label);
    if (account.sourceLabel && envLabels.every((label) => account.sourceLabel!.includes(label))) {
      return account.sourceLabel;
    }
    return envLabels.join(", ");
  }
  return account.sourceLabel;
}

export function redactUsageEmails(text: string): string {
  return text.replace(/[^\s<>()[\],:;"]+@[^\s<>()[\],:;"]+/gu, "•••");
}
