import { P2pContractError, type CloseReason } from "@sovrel/p2p-transport";

export type GatewayP2pErrorCode =
  | "p2p_disabled"
  | "p2p_invalid_request"
  | "p2p_ticket_rejected"
  | "p2p_ticket_expired"
  | "p2p_ticket_consumed"
  | "p2p_binding_mismatch"
  | "p2p_identity_revoked"
  | "p2p_authorization_changed"
  | "p2p_policy_disallowed"
  | "p2p_limit_exceeded"
  | "p2p_attempt_limit"
  | "p2p_session_limit"
  | "p2p_device_attempt_exists"
  | "p2p_session_not_found"
  | "p2p_offer_invalid"
  | "p2p_answer_invalid"
  | "p2p_candidate_rejected"
  | "p2p_datachannel_rejected"
  | "p2p_runtime_unavailable"
  | "p2p_webrtc_failed"
  | "p2p_ice_failed"
  | "p2p_timeout"
  | "p2p_noise_unavailable"
  | "p2p_noise_protocol_error"
  | "p2p_fragment_protocol_error"
  | "p2p_staged_request_blocked"
  | "p2p_write_hazard"
  | "p2p_cleanup_failed"
  | "p2p_cleanup_blocked"
  | "p2p_cancelled"
  | "p2p_closed";

const TRANSIENT_CODES = new Set<GatewayP2pErrorCode>([
  "p2p_runtime_unavailable",
  "p2p_webrtc_failed",
  "p2p_ice_failed",
  "p2p_timeout",
]);

export interface GatewayP2pErrorOptions {
  readonly cause?: unknown;
  readonly retryable?: boolean;
}

export class GatewayP2pError extends Error {
  readonly code: GatewayP2pErrorCode;
  readonly retryable: boolean;

  constructor(
    code: GatewayP2pErrorCode,
    message: string = code,
    options: GatewayP2pErrorOptions = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "GatewayP2pError";
    this.code = code;
    this.retryable = options.retryable ?? TRANSIENT_CODES.has(code);
  }
}

export function normalizeGatewayP2pError(
  error: unknown,
  fallback: GatewayP2pErrorCode = "p2p_webrtc_failed",
): GatewayP2pError {
  if (error instanceof GatewayP2pError) return error;
  return new GatewayP2pError(fallback, fallback, { cause: error });
}

export function gatewayP2pErrorFromContract(
  error: P2pContractError,
  fallback: GatewayP2pErrorCode = "p2p_invalid_request",
): GatewayP2pError {
  switch (error.code) {
    case "expired":
    case "ticket_expired":
    case "future_dated":
      return new GatewayP2pError("p2p_ticket_expired", "P2P ticket is no longer active", {
        cause: error,
        retryable: false,
      });
    case "ticket_consumed":
      return new GatewayP2pError("p2p_ticket_consumed", "P2P ticket was already consumed", {
        cause: error,
        retryable: false,
      });
    case "stale_route_generation":
      return new GatewayP2pError("p2p_authorization_changed", "P2P route generation is stale", {
        cause: error,
        retryable: false,
      });
    case "role_mismatch":
    case "digest_mismatch":
    case "digest_verification_failed":
    case "replay_conflict":
    case "nonce_reuse":
      return new GatewayP2pError("p2p_binding_mismatch", "P2P binding verification failed", {
        cause: error,
        retryable: false,
      });
    case "quota_exceeded":
    case "fragment_count_exceeded":
    case "logical_message_too_large":
      return new GatewayP2pError("p2p_limit_exceeded", "P2P contract limit was exceeded", {
        cause: error,
        retryable: false,
      });
    case "unsupported_transport_profile":
    case "unsupported_version":
      return new GatewayP2pError("p2p_policy_disallowed", "P2P profile is not allowed", {
        cause: error,
        retryable: false,
      });
    case "frame_too_short":
    case "frame_too_long":
    case "length_mismatch":
    case "reserved_nonzero":
    case "unknown_kind":
    case "fragment_metadata_mismatch":
    case "fragment_out_of_order":
    case "fragment_duplicate":
    case "fragment_gap":
    case "sequence_out_of_order":
    case "basic_constraint_violation":
      return new GatewayP2pError("p2p_fragment_protocol_error", "P2P frame framing is invalid", {
        cause: error,
        retryable: false,
      });
    default:
      return new GatewayP2pError(fallback, "P2P input failed contract validation", {
        cause: error,
        retryable: false,
      });
  }
}

export function errorCodeForCloseReason(reason: CloseReason): GatewayP2pErrorCode {
  switch (reason) {
    case "revoked":
      return "p2p_identity_revoked";
    case "cancelled":
      return "p2p_cancelled";
    case "timeout":
      return "p2p_timeout";
    case "policy_changed":
      return "p2p_authorization_changed";
    case "replay":
      return "p2p_binding_mismatch";
    case "protocol_error":
      return "p2p_noise_protocol_error";
    case "failed":
      return "p2p_webrtc_failed";
    case "normal":
      return "p2p_closed";
  }
}

export function gatewayP2pCloseReasonForError(error: GatewayP2pError): CloseReason {
  switch (error.code) {
    case "p2p_identity_revoked":
    case "p2p_ticket_consumed":
      return "revoked";
    case "p2p_authorization_changed":
    case "p2p_policy_disallowed":
    case "p2p_staged_request_blocked":
      return "policy_changed";
    case "p2p_timeout":
      return "timeout";
    case "p2p_binding_mismatch":
      return "replay";
    case "p2p_cancelled":
      return "cancelled";
    default:
      return "failed";
  }
}

export function gatewayP2pCleanError(
  error: unknown,
  fallback: GatewayP2pErrorCode,
): GatewayP2pError {
  if (error instanceof GatewayP2pError) return error;
  if (error instanceof P2pContractError) {
    return gatewayP2pErrorFromContract(error, fallback);
  }
  return normalizeGatewayP2pError(error, fallback);
}

