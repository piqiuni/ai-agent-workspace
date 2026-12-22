export type P2pContractErrorCode =
  | "expected_object"
  | "expected_array"
  | "expected_string"
  | "expected_boolean"
  | "expected_integer"
  | "missing_field"
  | "unknown_field"
  | "unsupported_version"
  | "invalid_format"
  | "out_of_range"
  | "sensitive_field"
  | "protocol_invariant"
  | "role_mismatch"
  | "digest_mismatch"
  | "stale_route_generation"
  | "expired"
  | "future_dated"
  | "ticket_expired"
  | "ticket_consumed"
  | "basic_constraint_violation"
  | "frame_too_short"
  | "frame_too_long"
  | "length_mismatch"
  | "reserved_nonzero"
  | "unknown_kind"
  | "fragment_metadata_mismatch"
  | "fragment_out_of_order"
  | "fragment_duplicate"
  | "fragment_gap"
  | "fragment_count_exceeded"
  | "logical_message_too_large"
  | "digest_verification_failed"
  | "replay_conflict"
  | "nonce_reuse"
  | "sequence_out_of_order"
  | "quota_exceeded"
  | "unsupported_transport_profile"
  | "quality_not_accepted"
  | "switch_blocked"
  | "input_not_string"
  | "input_too_large"
  | "unexpected_bom"
  | "unexpected_end"
  | "unexpected_token"
  | "invalid_string"
  | "invalid_escape"
  | "invalid_unicode_scalar"
  | "invalid_control_character"
  | "duplicate_key"
  | "string_too_long"
  | "invalid_number"
  | "number_out_of_range"
  | "nesting_too_deep";

export interface P2pContractIssue {
  readonly code: P2pContractErrorCode;
  readonly path: string;
  readonly message: string;
}

export class P2pContractError extends Error {
  readonly code: P2pContractErrorCode;
  readonly path: string;
  readonly issues: readonly P2pContractIssue[];

  constructor(
    code: P2pContractErrorCode,
    message: string,
    path = "$",
    issues?: readonly P2pContractIssue[],
  ) {
    super(message);
    this.name = "P2pContractError";
    this.code = code;
    this.path = path;
    this.issues = issues ? Object.freeze([...issues]) : Object.freeze([{ code, path, message }]);
  }
}

export type ValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly issues: readonly P2pContractIssue[] };
