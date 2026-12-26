import {
  UsageLimitSourceError,
  type ProviderConsumeResetCreditOutcome,
  type ProviderConsumeResetCreditResult,
  type ServerProviderResetCreditOption,
} from "@t3tools/contracts";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Option from "effect/Option";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
// oxlint-disable effecttsgo/deterministic-keys, effecttsgo/global-date -- Parses codex-multi-auth output and its wall-clock timestamps.

import * as ProcessRunner from "../../processRunner.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";

export type CmaUsageWindowId = "primary" | "secondary";

export interface CmaUsageWindow {
  readonly id: CmaUsageWindowId;
  readonly label: string;
  readonly usedPercent: number;
  readonly windowMinutes?: number;
  readonly resetsAt?: string;
}

export interface CmaUsageSubscription {
  readonly planType?: string;
  readonly planDisplayName?: string;
  readonly subscriptionPlan?: string;
  readonly billingPeriod?: string;
  readonly active?: boolean;
  readonly expiresAt?: string;
  readonly renewsAt?: string;
  readonly willRenew?: boolean;
}

export const CMA_NEXT_RESET_CREDIT_ID = "cma-next";

export interface CmaResetCredits {
  readonly availableCount: number;
  readonly nextExpiresAt?: string;
  readonly nextCreditId?: string;
  readonly options?: ReadonlyArray<ServerProviderResetCreditOption>;
}

export interface CmaUsageAccount {
  readonly id: string;
  readonly workspaceId?: string;
  readonly email?: string;
  readonly plan?: string;
  readonly enabled: boolean;
  readonly current?: boolean;
  readonly error?: string;
  readonly subscription?: CmaUsageSubscription;
  readonly resetCredits?: CmaResetCredits;
  readonly quota: {
    readonly checkedAt?: string;
    readonly windows: ReadonlyArray<CmaUsageWindow>;
  };
}

export type CmaProbeFailureKind =
  | "notInstalled"
  | "commandFailed"
  | "timedOut"
  | "invalidJson"
  | "throttled";

export type CmaCommand = "status" | "forecast" | "limits" | "resets" | "subscription";

export class CmaProbeFailure extends Schema.TaggedError<CmaProbeFailure>()("CmaProbeFailure", {
  command: Schema.Literals(["status", "forecast", "limits", "resets", "subscription"]),
  kind: Schema.Literals(["notInstalled", "commandFailed", "timedOut", "invalidJson", "throttled"]),
}) {
  override get message(): string {
    switch (this.kind) {
      case "notInstalled":
        return "codex-multi-auth is not installed.";
      case "timedOut":
        return `codex-multi-auth ${this.command} timed out.`;
      case "invalidJson":
        return `codex-multi-auth ${this.command} returned invalid JSON.`;
      case "commandFailed":
        return `codex-multi-auth ${this.command} failed.`;
      case "throttled":
        return "The CMA live usage check was throttled.";
    }
  }
}

const isCmaProbeFailure = Schema.is(CmaProbeFailure);

export class CmaUsageReader extends Context.Service<
  CmaUsageReader,
  {
    readonly readProgress: (
      live: boolean,
      publish: (accounts: readonly CmaUsageAccount[]) => Effect.Effect<void>,
    ) => Effect.Effect<readonly CmaUsageAccount[], CmaProbeFailure>;
    readonly read: Effect.Effect<ReadonlyArray<CmaUsageAccount>, CmaProbeFailure>;
    /** Reads the saved accounts only, without the slower quota, reset and subscription commands. */
    readonly readSaved: Effect.Effect<ReadonlyArray<CmaUsageAccount>, CmaProbeFailure>;
    readonly resolveAccountRef: (accountId: string) => Effect.Effect<string, UsageLimitSourceError>;
    readonly redeemResetCredit: (
      accountId: string,
    ) => Effect.Effect<ProviderConsumeResetCreditResult, UsageLimitSourceError>;
  }
>()("t3/usage/CmaUsageReader") {}

type JsonRecord = Readonly<Record<string, unknown>>;

const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const optionalString = (record: JsonRecord, key: string): string | undefined => {
  const value = record[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
};

const optionalNumber = (record: JsonRecord, key: string): number | undefined => {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
};

const optionalBoolean = (record: JsonRecord, key: string): boolean | undefined => {
  const value = record[key];
  return typeof value === "boolean" ? value : undefined;
};

const isoFromMillis = (value: number | undefined): string | undefined => {
  if (value === undefined || value < 0) return undefined;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
};

const isoFromString = (value: string | undefined): string | undefined => {
  if (value === undefined) return undefined;
  const millis = Date.parse(value);
  return Number.isFinite(millis) ? new Date(millis).toISOString() : undefined;
};

const labelAccountId = (record: JsonRecord): string | undefined => {
  const label = optionalString(record, "label") ?? optionalString(record, "accountLabel");
  return label?.match(/\bid:([^\]),\s]+)/i)?.[1];
};

const labelEmail = (record: JsonRecord): string | undefined => {
  const label = optionalString(record, "label") ?? optionalString(record, "accountLabel");
  const email = label?.match(/,\s*([^,\s()]+@[^,\s()]+),\s*id:/i)?.[1];
  return email && !email.includes("***") ? email : undefined;
};

// primary/secondary are positions: a weekly-only account reports its weekly quota as primary.
const quotaWindowLabel = (windowMinutes: number | undefined) => {
  if (windowMinutes === undefined) return "Quota";
  if (windowMinutes % 1_440 === 0) return `${windowMinutes / 1_440}-day`;
  if (windowMinutes % 60 === 0) return `${windowMinutes / 60}-hour`;
  return `${windowMinutes}-minute`;
};

const accountIdentity = (record: JsonRecord, index: number): string =>
  optionalString(record, "id") ??
  optionalString(record, "accountId") ??
  optionalString(record, "account_id") ??
  optionalString(record, "email") ??
  labelAccountId(record) ??
  `cma-${index}`;

const identityCandidates = (record: JsonRecord, index: number): ReadonlyArray<string> => [
  ...new Set(
    [
      accountIdentity(record, index),
      optionalString(record, "id"),
      optionalString(record, "accountId"),
      optionalString(record, "account_id"),
      optionalString(record, "email"),
      labelAccountId(record),
      optionalString(record, "label"),
      String(index),
      `cma-${index}`,
    ].filter((value): value is string => value !== undefined),
  ),
];

const accountList = (value: unknown, command: CmaCommand): ReadonlyArray<JsonRecord> => {
  const accounts = Array.isArray(value) ? value : isRecord(value) ? value.accounts : undefined;
  if (!Array.isArray(accounts)) {
    throw new CmaProbeFailure({ command, kind: "invalidJson" });
  }
  return accounts.map((account) => {
    if (!isRecord(account)) throw new CmaProbeFailure({ command, kind: "invalidJson" });
    return account;
  });
};

const subscriptionRecord = (record: JsonRecord): CmaUsageSubscription | undefined => {
  const planType = optionalString(record, "planType");
  const planDisplayName =
    optionalString(record, "planDisplayName") ?? optionalString(record, "planLabel");
  const subscriptionPlan = optionalString(record, "subscriptionPlan");
  const billingPeriod = optionalString(record, "billingPeriod");
  const active = optionalBoolean(record, "active");
  const expiresAt = isoFromString(optionalString(record, "expiresAt"));
  const renewsAt = isoFromString(optionalString(record, "renewsAt"));
  const willRenew = optionalBoolean(record, "willRenew");
  const subscription: CmaUsageSubscription = {
    ...(planType ? { planType } : {}),
    ...(planDisplayName ? { planDisplayName } : {}),
    ...(subscriptionPlan ? { subscriptionPlan } : {}),
    ...(billingPeriod ? { billingPeriod } : {}),
    ...(active !== undefined ? { active } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    ...(renewsAt ? { renewsAt } : {}),
    ...(willRenew !== undefined ? { willRenew } : {}),
  };
  return Object.keys(subscription).length === 0 ? undefined : subscription;
};

const quotaWindow = (
  record: JsonRecord,
  key: "primary" | "secondary",
  command: "status" | "limits" = "status",
): CmaUsageWindow | undefined => {
  const value = record[key];
  if (value === null || value === undefined) return undefined;
  if (!isRecord(value)) {
    throw new CmaProbeFailure({ command, kind: "invalidJson" });
  }
  const usedPercent = optionalNumber(value, "usedPercent");
  if (usedPercent === undefined) return undefined;
  if (usedPercent < 0 || usedPercent > 100) {
    throw new CmaProbeFailure({ command, kind: "invalidJson" });
  }
  const windowMinutes = optionalNumber(value, "windowMinutes");
  if (
    (value.windowMinutes != null && windowMinutes === undefined) ||
    (windowMinutes !== undefined && windowMinutes < 0)
  ) {
    throw new CmaProbeFailure({ command, kind: "invalidJson" });
  }
  if (windowMinutes === 0) return undefined;
  const resetAtMs = optionalNumber(value, "resetAtMs");
  if (
    (value.resetAtMs != null && resetAtMs === undefined) ||
    (resetAtMs !== undefined && resetAtMs < 0)
  ) {
    throw new CmaProbeFailure({ command, kind: "invalidJson" });
  }
  const resetsAt = isoFromMillis(resetAtMs);
  return {
    id: key,
    label: quotaWindowLabel(windowMinutes),
    usedPercent,
    ...(windowMinutes !== undefined ? { windowMinutes } : {}),
    ...(resetsAt ? { resetsAt } : {}),
  };
};

const parseQuotaWindows = (
  quota: JsonRecord,
  command: "status" | "limits",
): ReadonlyArray<CmaUsageWindow> =>
  [quotaWindow(quota, "primary", command), quotaWindow(quota, "secondary", command)].filter(
    (window): window is CmaUsageWindow => window !== undefined,
  );

const tryParseLimitsQuota = (
  quota: JsonRecord | undefined,
):
  | { readonly windows: ReadonlyArray<CmaUsageWindow>; readonly updatedAt: number | undefined }
  | undefined => {
  if (!quota) return undefined;
  try {
    return {
      windows: parseQuotaWindows(quota, "limits"),
      updatedAt: optionalNumber(quota, "updatedAt"),
    };
  } catch {
    return undefined;
  }
};

const indexByCandidate = (records: ReadonlyArray<JsonRecord>): ReadonlyMap<string, JsonRecord> => {
  const map = new Map<string, JsonRecord>();
  records.forEach((record, index) => {
    for (const candidate of identityCandidates(record, index)) {
      if (!map.has(candidate)) map.set(candidate, record);
    }
  });
  return map;
};

const matchByIdentity = (
  map: ReadonlyMap<string, JsonRecord>,
  record: JsonRecord,
  index: number,
): JsonRecord | undefined =>
  map.get(accountIdentity(record, index)) ??
  identityCandidates(record, index)
    .map((candidate) => map.get(candidate))
    .find((candidate): candidate is JsonRecord => candidate !== undefined);

interface ParsedCmaResetAccount {
  readonly index: number;
  readonly email?: string;
  readonly availableCount: number;
  readonly nextExpiresAt?: string;
  readonly options?: ReadonlyArray<ServerProviderResetCreditOption>;
}

const stripTerminalControl = (raw: string): string =>
  raw.replaceAll("\u0000", "").replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");

const extractTrailingTitle = (raw: string): { readonly body: string; readonly title?: string } => {
  const trimmed = raw.trim();
  if (!trimmed.endsWith(")")) return { body: trimmed };
  let depth = 0;
  for (let index = trimmed.length - 1; index >= 0; index -= 1) {
    const ch = trimmed[index];
    if (ch === ")") depth += 1;
    else if (ch === "(") {
      depth -= 1;
      if (depth === 0) {
        const title = trimmed.slice(index + 1, -1).trim();
        const body = trimmed.slice(0, index).trim();
        return title.length > 0 ? { body, title } : { body: trimmed };
      }
    }
  }
  return { body: trimmed };
};

const parseCmaResetsList = (raw: string): ReadonlyArray<ParsedCmaResetAccount> => {
  const lines = stripTerminalControl(raw).split(/\r?\n/);
  const accounts: Array<{
    index: number;
    email?: string;
    availableCount: number;
    earliestExpiryMs?: number;
    titles: Map<string, { count: number; earliestExpiryMs?: number }>;
  }> = [];
  let current: (typeof accounts)[number] | undefined;

  for (const line of lines) {
    const accountMatch = line.match(
      /^\s*Account\s+(\d+)\s*\(([^)]+)\)\s*:\s*(\d+)\s+reset\s+credits?/i,
    );
    if (accountMatch) {
      const accountNumber = Number(accountMatch[1]);
      const rawIdentity = accountMatch[2]?.trim() ?? "";
      const availableCount = Number(accountMatch[3]);
      if (
        Number.isInteger(accountNumber) &&
        accountNumber >= 1 &&
        Number.isInteger(availableCount) &&
        availableCount >= 0
      ) {
        const emailMatch = rawIdentity.match(/([^\s,()]+@[^\s,()]+)/);
        const email = emailMatch?.[1] && !emailMatch[1].includes("***") ? emailMatch[1] : undefined;
        current = {
          index: accountNumber - 1,
          ...(email ? { email } : {}),
          availableCount,
          titles: new Map(),
        };
        accounts.push(current);
      } else {
        current = undefined;
      }
      continue;
    }

    if (!current) continue;
    const creditMatch = line.match(/^\s*-\s*credit\s+#\d+\s*:\s*(.+)$/i);
    if (!creditMatch?.[1]) continue;
    const { body, title } = extractTrailingTitle(creditMatch[1]);
    const expiryMatch = body.match(/^expires\s+(.+)$/i);
    const expiryMillis = expiryMatch?.[1] ? Date.parse(expiryMatch[1].trim()) : Number.NaN;
    const validExpiryMs = Number.isFinite(expiryMillis) ? expiryMillis : undefined;
    if (
      validExpiryMs !== undefined &&
      (current.earliestExpiryMs === undefined || validExpiryMs < current.earliestExpiryMs)
    ) {
      current.earliestExpiryMs = validExpiryMs;
    }
    if (title) {
      const existing = current.titles.get(title);
      if (existing) {
        existing.count += 1;
        if (
          validExpiryMs !== undefined &&
          (existing.earliestExpiryMs === undefined || validExpiryMs < existing.earliestExpiryMs)
        ) {
          existing.earliestExpiryMs = validExpiryMs;
        }
      } else {
        current.titles.set(title, {
          count: 1,
          ...(validExpiryMs !== undefined ? { earliestExpiryMs: validExpiryMs } : {}),
        });
      }
    }
  }

  return accounts.map((entry) => {
    const nextExpiresAt = isoFromMillis(entry.earliestExpiryMs);
    const options: ReadonlyArray<ServerProviderResetCreditOption> =
      entry.availableCount > 0
        ? [...entry.titles.entries()].map(([label, detail], index) => {
            const expiresAt = isoFromMillis(detail.earliestExpiryMs);
            return {
              creditId:
                index === 0 ? CMA_NEXT_RESET_CREDIT_ID : `${CMA_NEXT_RESET_CREDIT_ID}-${index + 1}`,
              label,
              description: "Clears the current rate-limit windows.",
              availableCount: detail.count,
              ...(expiresAt ? { expiresAt } : {}),
            };
          })
        : [];
    return {
      index: entry.index,
      ...(entry.email ? { email: entry.email } : {}),
      availableCount: entry.availableCount,
      ...(nextExpiresAt ? { nextExpiresAt } : {}),
      ...(options.length > 0 ? { options } : {}),
    };
  });
};

const CMA_REDEEM_OUTCOMES: Readonly<Record<string, ProviderConsumeResetCreditOutcome>> = {
  reset: "reset",
  nothingtoreset: "nothingToReset",
  nocredit: "noCredit",
  alreadyredeemed: "alreadyRedeemed",
};

export const parseCmaRedeemOutcome = (
  raw: string,
): ProviderConsumeResetCreditOutcome | undefined => {
  const cleaned = stripTerminalControl(raw);
  const match = cleaned.match(
    /\bAccount\s+\d+\s*:\s*(reset|nothingToReset|noCredit|alreadyRedeemed)\b/i,
  );
  if (!match?.[1]) return undefined;
  return CMA_REDEEM_OUTCOMES[match[1].toLowerCase()];
};

/** What the CLI says went wrong, without the emails that it names accounts by. */
const firstErrorLine = (raw: string): string | undefined =>
  stripTerminalControl(raw)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0)
    ?.replace(/[^\s@<>()[\]"',;:=]+@[^\s@<>()[\]"',;:=]+/gu, "[email]");

const normalizeAccounts = (
  status: ReadonlyArray<JsonRecord>,
  subscriptions: ReadonlyArray<JsonRecord>,
  _observedAt: string,
  limits: ReadonlyArray<JsonRecord> = [],
  resets: ReadonlyArray<ParsedCmaResetAccount> = [],
): ReadonlyArray<CmaUsageAccount> => {
  const subscriptionByCandidate = indexByCandidate(subscriptions);
  const limitsByCandidate = indexByCandidate(limits);
  const resetsByEmail = new Map<string, ParsedCmaResetAccount>();
  const resetsByIndex = new Map<number, ParsedCmaResetAccount>();
  for (const entry of resets) {
    if (entry.email && !resetsByEmail.has(entry.email.toLowerCase())) {
      resetsByEmail.set(entry.email.toLowerCase(), entry);
    }
    if (!resetsByIndex.has(entry.index)) {
      resetsByIndex.set(entry.index, entry);
    }
  }

  return status.map((record, index) => {
    const nestedSubscription = isRecord(record.subscription) ? record.subscription : undefined;
    const subscription = matchByIdentity(subscriptionByCandidate, record, index);
    const limitsRecord = matchByIdentity(limitsByCandidate, record, index);
    const subscriptionData = subscriptionRecord({
      ...nestedSubscription,
      ...subscription,
    });
    const statusQuota = isRecord(record.quota) ? record.quota : {};
    const statusUpdatedAt = optionalNumber(statusQuota, "updatedAt");
    const statusWindows = parseQuotaWindows(statusQuota, "status");
    const parsedLimits = tryParseLimitsQuota(
      limitsRecord && isRecord(limitsRecord.quota) ? limitsRecord.quota : undefined,
    );
    const useLimitsQuota =
      parsedLimits !== undefined &&
      parsedLimits.windows.length > 0 &&
      (statusUpdatedAt === undefined ||
        (parsedLimits.updatedAt !== undefined && parsedLimits.updatedAt >= statusUpdatedAt));
    const windows = useLimitsQuota ? parsedLimits.windows : statusWindows;
    const checkedAt = isoFromMillis(useLimitsQuota ? parsedLimits.updatedAt : statusUpdatedAt);
    const plan =
      subscriptionData?.planDisplayName ??
      subscriptionData?.planType ??
      subscriptionData?.subscriptionPlan ??
      optionalString(record, "plan") ??
      optionalString(nestedSubscription ?? {}, "planLabel") ??
      optionalString(nestedSubscription ?? {}, "planType");

    const email = optionalString(record, "email") ?? labelEmail(record);
    const workspaceId =
      optionalString(record, "workspaceId") ??
      optionalString(record, "accountId") ??
      optionalString(record, "account_id") ??
      labelAccountId(record);
    const accountIndex = optionalNumber(record, "index") ?? index;
    const parsedReset =
      (email ? resetsByEmail.get(email.toLowerCase()) : undefined) ??
      resetsByIndex.get(accountIndex);
    const statusResetCreditsAvailable = optionalNumber(record, "resetCreditsAvailable");
    const resetCredits: CmaResetCredits | undefined = parsedReset
      ? {
          availableCount: parsedReset.availableCount,
          ...(parsedReset.nextExpiresAt ? { nextExpiresAt: parsedReset.nextExpiresAt } : {}),
          ...(parsedReset.availableCount > 0 ? { nextCreditId: CMA_NEXT_RESET_CREDIT_ID } : {}),
          ...(parsedReset.options ? { options: parsedReset.options } : {}),
        }
      : statusResetCreditsAvailable !== undefined && statusResetCreditsAvailable >= 0
        ? {
            availableCount: Math.floor(statusResetCreditsAvailable),
            ...(Math.floor(statusResetCreditsAvailable) > 0
              ? { nextCreditId: CMA_NEXT_RESET_CREDIT_ID }
              : {}),
          }
        : undefined;
    const current = optionalBoolean(record, "current");
    const markers = Array.isArray(record.markers)
      ? record.markers.filter((marker): marker is string => typeof marker === "string")
      : [];
    const blocked = markers.some(
      (marker) => marker.startsWith("token-invalid") || marker.startsWith("cooldown:auth-failure"),
    )
      ? "Codex sign-in required."
      : markers.some((marker) => marker === "rate-limited" || marker.startsWith("cooldown:")) &&
          // A spent window with a reset time already explains the limit; the row shows it.
          !windows.some((window) => window.usedPercent >= 100 && window.resetsAt !== undefined)
        ? "Codex account temporarily unavailable."
        : undefined;
    const error =
      blocked ??
      optionalString(limitsRecord ?? {}, "error") ??
      optionalString(subscription ?? {}, "error") ??
      optionalString(record, "error");
    return {
      id: accountIdentity(record, index),
      ...(workspaceId ? { workspaceId } : {}),
      ...(email ? { email } : {}),
      ...(plan ? { plan } : {}),
      enabled: optionalBoolean(record, "enabled") ?? true,
      ...(current !== undefined ? { current } : {}),
      ...(error ? { error } : {}),
      ...(subscriptionData ? { subscription: subscriptionData } : {}),
      ...(resetCredits ? { resetCredits } : {}),
      quota: {
        ...(checkedAt ? { checkedAt } : {}),
        windows,
      },
    };
  });
};

export const normalizeCmaUsage = (
  status: unknown,
  subscriptions: unknown,
  observedAt: string,
  limits?: unknown,
  resetsText?: string,
): ReadonlyArray<CmaUsageAccount> =>
  normalizeAccounts(
    accountList(status, "status"),
    accountList(subscriptions, "subscription"),
    observedAt,
    limits === undefined ? [] : accountList(limits, "limits"),
    resetsText === undefined ? [] : parseCmaResetsList(resetsText),
  );

export const decodeCmaJson = (raw: string): unknown => {
  const trimmed = raw
    .replaceAll("\u0000", "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .trim();
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    const start = [...trimmed].findIndex((character) => character === "{" || character === "[");
    if (start === -1) throw new Error("No JSON document");
    const opening = trimmed[start];
    const closing = opening === "{" ? "}" : "]";
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = start; index < trimmed.length; index += 1) {
      const character = trimmed[index];
      if (inString) {
        if (escaped) escaped = false;
        else if (character === "\\") escaped = true;
        else if (character === '"') inString = false;
        continue;
      }
      if (character === '"') {
        inString = true;
      } else if (character === opening) {
        depth += 1;
      } else if (character === closing) {
        depth -= 1;
        if (depth === 0) {
          return JSON.parse(trimmed.slice(start, index + 1)) as unknown;
        }
      }
    }
    throw new Error("Incomplete JSON document");
  }
};

const decodeJson = Effect.fn("CmaUsageReader.decodeJson")(function* (
  raw: string,
  command: CmaCommand,
) {
  return yield* Effect.try({
    try: () => decodeCmaJson(raw),
    catch: () => new CmaProbeFailure({ command, kind: "invalidJson" }),
  });
});

const failureKind = (error: ProcessRunner.ProcessRunError): CmaProbeFailureKind => {
  if (error._tag === "ProcessTimeoutError") return "timedOut";
  if (error._tag === "ProcessSpawnError") {
    const cause = error.cause as { readonly code?: unknown };
    if (cause?.code === "ENOENT") return "notInstalled";
  }
  return "commandFailed";
};

export const cliInvocation = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  return platform === "win32"
    ? {
        command: environment.ComSpec ?? "cmd.exe",
        prefix: ["/d", "/s", "/c", "codex-multi-auth.cmd"],
      }
    : { command: "codex-multi-auth", prefix: [] as ReadonlyArray<string> };
});

const make = Effect.gen(function* () {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const cmaInvocation = yield* cliInvocation;
  const runJson = Effect.fn("CmaUsageReader.runJson")(function* (
    command: CmaCommand,
    extraArgs: ReadonlyArray<string> = [],
    timeout: "15 seconds" | "30 seconds" = "15 seconds",
  ) {
    const result = yield* processRunner
      .run({
        command: cmaInvocation.command,
        args: [...cmaInvocation.prefix, command, "--json", ...extraArgs],
        timeout,
      })
      .pipe(Effect.mapError((error) => new CmaProbeFailure({ command, kind: failureKind(error) })));
    if (result.timedOut) return yield* new CmaProbeFailure({ command, kind: "timedOut" });
    if (result.code !== 0) return yield* new CmaProbeFailure({ command, kind: "commandFailed" });
    const stdoutResult = yield* decodeJson(result.stdout, command).pipe(Effect.result);
    return stdoutResult._tag === "Success"
      ? stdoutResult.success
      : yield* decodeJson(result.stderr, command);
  });

  const runText = Effect.fn("CmaUsageReader.runText")(function* (
    command: CmaCommand,
    args: ReadonlyArray<string>,
    timeout: "15 seconds" | "30 seconds" = "15 seconds",
  ) {
    const result = yield* processRunner
      .run({
        command: cmaInvocation.command,
        args: [...cmaInvocation.prefix, command, ...args],
        timeout,
      })
      .pipe(Effect.mapError((error) => new CmaProbeFailure({ command, kind: failureKind(error) })));
    if (result.timedOut) return yield* new CmaProbeFailure({ command, kind: "timedOut" });
    if (result.code !== 0) return yield* new CmaProbeFailure({ command, kind: "commandFailed" });
    return result.stdout.trim().length > 0 ? result.stdout : result.stderr;
  });

  const metadata = yield* Cache.make({
    capacity: 1,
    timeToLive: "5 minutes",
    lookup: Effect.fn("CmaUsageReader.readMetadata")(function* (_identity: string) {
      const resetsResult = yield* runText("resets", ["list", "--refresh"], "30 seconds").pipe(
        Effect.result,
      );
      const resets =
        resetsResult._tag === "Success" ? parseCmaResetsList(resetsResult.success) : [];
      const subscriptionResult = yield* runJson("subscription").pipe(Effect.result);
      const subscriptions =
        subscriptionResult._tag === "Success"
          ? yield* Effect.try({
              try: () => accountList(subscriptionResult.success, "subscription"),
              catch: (error) =>
                isCmaProbeFailure(error)
                  ? error
                  : new CmaProbeFailure({ command: "subscription", kind: "invalidJson" }),
            }).pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<JsonRecord>))
          : [];
      return { subscriptions, resets };
    }),
  });

  const readStatus = Effect.gen(function* () {
    const statusValue = yield* runJson("status");
    return yield* Effect.try({
      try: () => accountList(statusValue, "status"),
      catch: (error) =>
        isCmaProbeFailure(error)
          ? error
          : new CmaProbeFailure({ command: "status", kind: "invalidJson" }),
    });
  });

  const readSaved = Effect.gen(function* () {
    const observedAt = DateTime.formatIso(yield* DateTime.now);
    return normalizeAccounts(yield* readStatus, [], observedAt);
  });

  const lastLiveAt = yield* Ref.make<number | undefined>(undefined);
  const readProgress = Effect.fn("CmaUsageReader.readProgress")(function* (
    live: boolean,
    publish: (accounts: readonly CmaUsageAccount[]) => Effect.Effect<void>,
  ) {
    const now = yield* DateTime.now;
    const observedAt = DateTime.formatIso(now);
    const nowMs = DateTime.toEpochMillis(now);
    const initial = yield* readStatus;
    // CMA skips quota probes for five minutes but still fetches unrelated reserve usage.
    const refresh = initial.some((record) => {
      if (record.enabled === false) return false;
      const quota = isRecord(record.quota) ? record.quota : {};
      const updated = optionalNumber(quota, "updatedAt");
      if (updated === undefined || updated > nowMs || nowMs - updated >= 300_000) return true;
      const windows = tryParseLimitsQuota(quota)?.windows;
      return (
        !windows?.length ||
        windows.some((window) => window.resetsAt && Date.parse(window.resetsAt) <= nowMs)
      );
    });
    const identityOf = (records: readonly JsonRecord[]) =>
      JSON.stringify(
        records.map((record, index) => [
          accountIdentity(record, index),
          record.email ?? labelEmail(record),
          record.workspaceId,
          record.resetCreditsAvailable,
        ]),
      );
    const existing = Option.getOrUndefined(yield* Cache.getOption(metadata, identityOf(initial)));
    const probe =
      live &&
      initial.some((record) => record.enabled !== false) &&
      (yield* Ref.modify(lastLiveAt, (last) =>
        last !== undefined && nowMs - last < 60000
          ? ([false, last] as const)
          : ([true, nowMs] as const),
      ));
    if (live && !probe) {
      return yield* new CmaProbeFailure({ command: "forecast", kind: "throttled" });
    }
    if (probe || refresh || !existing) {
      yield* publish(
        normalizeAccounts(initial, existing?.subscriptions ?? [], observedAt, [], existing?.resets),
      );
    }
    const liveResult = probe
      ? yield* runJson("forecast", ["--live"], "30 seconds").pipe(Effect.result)
      : undefined;
    const limitsResult =
      refresh && !probe
        ? yield* runJson("limits", ["--refresh"], "30 seconds").pipe(Effect.result)
        : undefined;
    const limits =
      limitsResult?._tag === "Success"
        ? yield* Effect.try({
            try: () => accountList(limitsResult.success, "limits"),
            catch: (error) =>
              isCmaProbeFailure(error)
                ? error
                : new CmaProbeFailure({ command: "limits", kind: "invalidJson" }),
          }).pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<JsonRecord>))
        : [];
    const status =
      limitsResult?._tag === "Success" || liveResult?._tag === "Success"
        ? yield* readStatus.pipe(Effect.orElseSucceed(() => initial))
        : initial;
    const identity = identityOf(status);
    if (status !== initial) {
      const previous = identity === identityOf(initial) ? existing : undefined;
      yield* publish(
        normalizeAccounts(
          status,
          previous?.subscriptions ?? [],
          observedAt,
          limits,
          previous?.resets,
        ),
      );
    }
    if (liveResult?._tag === "Failure") return yield* liveResult.failure;
    if (liveResult?._tag === "Success") {
      const report = liveResult.success;
      if (
        !isRecord(report) ||
        report.liveProbe !== true ||
        (Array.isArray(report.probeErrors) && report.probeErrors.length > 0) ||
        status === initial
      ) {
        return yield* new CmaProbeFailure({ command: "forecast", kind: "commandFailed" });
      }
    }
    const { subscriptions, resets } = yield* Cache.get(metadata, identity);
    return normalizeAccounts(status, subscriptions, observedAt, limits, resets);
  });

  const read = readProgress(false, () => Effect.void);

  const resolveAccountRef = Effect.fn("CmaUsageReader.resolveAccountRef")(function* (
    accountId: string,
  ) {
    const statusValue = yield* runJson("status").pipe(
      Effect.mapError((error) => new UsageLimitSourceError({ detail: error.message })),
    );
    const status = yield* Effect.try({
      try: () => accountList(statusValue, "status"),
      catch: () =>
        new UsageLimitSourceError({ detail: "codex-multi-auth status returned invalid JSON." }),
    });
    const matches = status
      .map((record, index) => ({ record, index }))
      .filter(({ record, index }) => accountIdentity(record, index) === accountId);
    const target = matches[0];
    if (target === undefined) {
      return yield* new UsageLimitSourceError({
        detail: "The CMA account is missing or no longer configured.",
      });
    }
    if (matches.length > 1) {
      return yield* new UsageLimitSourceError({
        detail: "The CMA account identity is ambiguous.",
      });
    }
    if (optionalBoolean(target.record, "enabled") === false) {
      return yield* new UsageLimitSourceError({
        detail: "The CMA account is disabled.",
      });
    }
    const accountIndex = optionalNumber(target.record, "index") ?? target.index;
    const accountNumber = Math.floor(accountIndex) + 1;
    if (!Number.isSafeInteger(accountNumber) || accountNumber < 1) {
      return yield* new UsageLimitSourceError({
        detail: "Could not determine the CMA account number.",
      });
    }
    return String(accountNumber);
  });

  const redeemResetCredit = Effect.fn("CmaUsageReader.redeemResetCredit")(function* (
    accountId: string,
  ): Effect.fn.Return<ProviderConsumeResetCreditResult, UsageLimitSourceError> {
    const accountRef = yield* resolveAccountRef(accountId);
    const result = yield* processRunner
      .run({
        command: cmaInvocation.command,
        args: [...cmaInvocation.prefix, "resets", "redeem", accountRef],
        timeout: "30 seconds",
      })
      .pipe(
        Effect.mapError(
          (error) =>
            new UsageLimitSourceError({
              detail: new CmaProbeFailure({ command: "resets", kind: failureKind(error) }).message,
            }),
        ),
      );
    if (result.timedOut) {
      return yield* new UsageLimitSourceError({
        detail: "codex-multi-auth resets redeem timed out.",
      });
    }
    if (result.code !== 0) {
      return yield* new UsageLimitSourceError({
        detail:
          firstErrorLine(result.stderr) ??
          firstErrorLine(result.stdout) ??
          "codex-multi-auth resets redeem failed.",
      });
    }
    const outcome = parseCmaRedeemOutcome(result.stdout) ?? parseCmaRedeemOutcome(result.stderr);
    if (!outcome) {
      return yield* new UsageLimitSourceError({
        detail: "codex-multi-auth resets redeem returned an unexpected response.",
      });
    }
    yield* Cache.invalidateAll(metadata);
    return { outcome } satisfies ProviderConsumeResetCreditResult;
  });

  return {
    read,
    readSaved,
    readProgress,
    resolveAccountRef,
    redeemResetCredit,
  } satisfies CmaUsageReader["Service"];
});

export const layer = Layer.effect(CmaUsageReader, make);
