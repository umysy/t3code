import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts/orchestrationV2";
import { classifyCodexManagedError } from "../../provider/CodexManagedErrors.ts";
function codexRotationReason(message: string): string | null {
  const parse = (value: unknown): string | null => {
    if (typeof value === "string") {
      try {
        return parse(JSON.parse(value));
      } catch {
        return null;
      }
    }
    if (typeof value !== "object" || value === null) return null;
    const error = "error" in value ? value.error : value;
    if (typeof error !== "object" || error === null) return null;
    if ("reason" in error && typeof error.reason === "string") {
      return error.reason.toLowerCase().replaceAll("_", "-");
    }
    return "message" in error && typeof error.message === "string" ? parse(error.message) : null;
  };

  try {
    const reason = parse(JSON.parse(message));
    if (reason !== null) return reason;
  } catch {
    // Fall through to the loose form used by proxy error text.
  }
  const reason = /\\?["']reason\\?["']\s*:\s*\\?["']([^"'\\]+?)\\?["']/iu.exec(message)?.[1];
  return reason?.toLowerCase().replaceAll("_", "-") ?? null;
}

function isCodexModelCapacity(message: string): boolean {
  const reason = codexRotationReason(message);
  if (reason !== null) {
    return (
      reason === "model-capacity" ||
      reason === "model-overloaded" ||
      reason === "capacity" ||
      reason === "overloaded"
    );
  }
  return /\bmodel(?:[-_ ]capacity|[-_ ]overloaded)\b/iu.test(message);
}

export function codexHasRotationBody(message: string): boolean {
  return (
    codexRotationReason(message) !== null ||
    isCodexModelCapacity(message) ||
    /\bcodex_runtime_rotation_pool_exhausted\b|All managed Codex accounts are temporarily unavailable for this runtime request/i.test(
      message,
    )
  );
}

export function classifyCodexResponse(
  failure: OrchestrationV2ProviderFailure,
  status: number | null,
  additionalMessage?: string,
): OrchestrationV2ProviderFailure {
  if (classifyCodexManagedError(failure.code)?.usageLimit) return failure;
  const rotationMessages = [failure.message, additionalMessage].filter(
    (message): message is string => message !== undefined,
  );
  if (rotationMessages.some(isCodexModelCapacity)) {
    return {
      ...failure,
      class: "provider_error",
      code: "codex_model_capacity",
      message:
        "OpenAI is at capacity for this model right now. Try again shortly or pick another model.",
      resetAt: null,
    };
  }
  if (
    rotationMessages.some((message) =>
      /\bcodex_runtime_rotation_pool_exhausted\b|All managed Codex accounts are temporarily unavailable for this runtime request/i.test(
        message,
      ),
    )
  ) {
    return {
      ...failure,
      class: "provider_error",
      code: "codex_runtime_rotation_pool_exhausted",
      message:
        "All managed Codex accounts are temporarily unavailable. Check account status and sign-in before retrying.",
      resetAt: null,
    };
  }
  if (status === 401 || failure.code === "unauthorized")
    return { ...failure, class: "permission_error", code: "codex_auth_required", resetAt: null };
  if (failure.class !== "usage_limit" && (status === 429 || failure.code === "rateLimitExceeded"))
    return { ...failure, class: "provider_error", code: "rateLimitExceeded", resetAt: null };
  return failure;
}
