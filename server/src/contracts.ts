export const PROVIDER_IDS = ["codex", "agy", "claude-code"] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

export const PROVIDER_CAPABILITIES = [
  "discover",
  "read",
  "stream",
  "send",
  "interrupt",
  "approval",
  "fork",
  "slash",
  "mention",
] as const;
export type ProviderCapability = (typeof PROVIDER_CAPABILITIES)[number];

export type CapabilitySupport = "supported" | "unsupported" | "unknown";
export type ProviderAvailability = "available" | "missing" | "unsupported" | "unknown";

export interface ProviderCapabilityDescriptor {
  provider: ProviderId;
  availability: ProviderAvailability;
  version: string | null;
  capabilities: Record<ProviderCapability, CapabilitySupport>;
}

export const SESSION_OWNERSHIPS = [
  "hub-owned",
  "native-external",
  "linked-readonly",
  "unknown",
] as const;
export type SessionOwnership = (typeof SESSION_OWNERSHIPS)[number];

export const SESSION_LIVE_OWNERS = ["hub", "external"] as const;
export type SessionLiveOwner = (typeof SESSION_LIVE_OWNERS)[number] | null;

export const API_ERROR_CODES = [
  "unauthenticated",
  "forbidden",
  "validation_failed",
  "not_found",
  "conflict",
  "payload_too_large",
  "unsupported_media_type",
  "rate_limited",
  "upstream_failed",
  "internal_error",
  "invalid_operation_id",
  "idempotency_key_reused",
  "operation_in_progress",
  "operation_outcome_unknown",
] as const;
export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

export interface ApiErrorResponse {
  error: string;
  code: ApiErrorCode;
  operationId?: string;
}

export type OperationState = "in_progress" | "completed" | "outcome_unknown";

export const IDEMPOTENCY_KEY_HEADER = "Idempotency-Key";

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function supportsIdempotency(method: string, pathname: string): boolean {
  const normalizedMethod = method.toUpperCase();
  const apiPath = pathname.replace(/^\/api(?=\/)/, "");
  if (!MUTATING_METHODS.has(normalizedMethod) || !/^\/(?:users|agents|hosts)(?:\/|$)/.test(apiPath)) {
    return false;
  }
  if (
    normalizedMethod === "POST" &&
    (
      apiPath === "/agents" ||
      /^\/hosts\/[^/]+\/services\/?$/.test(apiPath) ||
      /^\/hosts\/[^/]+\/sessions\/[^/]+\/exec\/?$/.test(apiPath)
    )
  ) {
    return false;
  }
  return true;
}

export function apiErrorCodeForStatus(status: number): ApiErrorCode {
  switch (status) {
    case 400:
      return "validation_failed";
    case 401:
      return "unauthenticated";
    case 403:
      return "forbidden";
    case 404:
      return "not_found";
    case 409:
      return "conflict";
    case 413:
      return "payload_too_large";
    case 415:
      return "unsupported_media_type";
    case 429:
      return "rate_limited";
    case 502:
    case 503:
    case 504:
      return "upstream_failed";
    default:
      return status >= 500 ? "internal_error" : "validation_failed";
  }
}
