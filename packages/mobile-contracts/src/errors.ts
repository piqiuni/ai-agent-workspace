export const PROTOCOL_ERROR_CODES = [
  "protocol_unsupported",
  "protocol_violation",
  "unexpected_message",
  "not_ready",
  "message_too_large",
  "unsupported_capability",
  "invalid_params",
  "unauthenticated",
  "authorization_revoked",
  "forbidden",
  "not_found",
  "conflict",
  "rate_limited",
  "busy",
  "slow_consumer",
  "resync_required",
  "cursor_expired",
  "page_token_expired",
  "subscription_limit_reached",
  "operation_id_reused",
  "operation_in_progress",
  "operation_outcome_unknown",
  "operation_history_expired",
  "deadline_exceeded",
  "transport_unavailable",
  "upstream_failed",
  "provider_unsupported",
  "internal_error",
] as const;

export type ProtocolErrorCode = (typeof PROTOCOL_ERROR_CODES)[number];

const ERROR_CODE_SET: ReadonlySet<string> = new Set(PROTOCOL_ERROR_CODES);

export function isProtocolErrorCode(value: unknown): value is ProtocolErrorCode {
  return typeof value === "string" && ERROR_CODE_SET.has(value);
}

export type ValidationIssueCode =
  | "expected_object"
  | "expected_array"
  | "expected_string"
  | "expected_boolean"
  | "expected_integer"
  | "expected_json_value"
  | "missing_field"
  | "unknown_field"
  | "invalid_value"
  | "invalid_format"
  | "out_of_range"
  | "unsupported_protocol_version"
  | "unknown_message_type"
  | "unsupported_capability"
  | "protocol_invariant";

export interface ValidationIssue {
  readonly path: string;
  readonly code: ValidationIssueCode;
  readonly message: string;
}

export class MobileProtocolContractError extends Error {
  readonly issues: readonly ValidationIssue[];

  constructor(message: string, issues: readonly ValidationIssue[]) {
    super(message);
    this.name = "MobileProtocolContractError";
    this.issues = issues;
  }
}
