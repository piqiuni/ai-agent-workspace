import { P2P_SIGNALING_CHANNEL, type P2PRole } from "./constants.js";

export type P2PSignalingAuditCode =
  | "invalid_frame"
  | "version_invalid"
  | "role_mismatch"
  | "frame_too_large"
  | "rate_limited"
  | "byte_quota"
  | "capacity"
  | "counterpart_offline"
  | "service_unavailable"
  | "invalid_envelope"
  | "invalid_digest"
  | "digest_mismatch"
  | "role_swap"
  | "replay"
  | "tamper"
  | "out_of_order"
  | "duplicate_confirmation"
  | "confirmation_out_of_order"
  | "expired"
  | "revoked"
  | "stale_binding"
  | "unsupported_profile"
  | "not_found"
  | "limit_exceeded"
  | "retry_limit"
  | "retry_cooldown"
  | "unavailable";

/**
 * Fixed-shape audit event. Route IDs, session IDs, device IDs, digests, raw
 * addresses, tokens, and payload bytes intentionally have no field here.
 */
export interface P2PSignalingAuditEvent {
  readonly timestamp: number;
  readonly event:
    | "p2p_signaling_forwarded"
    | "p2p_signaling_rejected"
    | "p2p_signaling_session_opened"
    | "p2p_signaling_envelope_accepted"
    | "p2p_signaling_envelope_confirmed"
    | "p2p_signaling_expired"
    | "p2p_signaling_revoked";
  readonly channel: typeof P2P_SIGNALING_CHANNEL;
  readonly role: P2PRole;
  readonly outcome: "success" | "denied";
  readonly code: P2PSignalingAuditCode | "ok";
  readonly bytes: number | null;
}

export type P2PSignalingAuditSink = (event: P2PSignalingAuditEvent) => void;

export function emitP2PSignalingAudit(
  sink: P2PSignalingAuditSink | undefined,
  timestamp: number,
  event: P2PSignalingAuditEvent["event"],
  role: P2PRole,
  outcome: P2PSignalingAuditEvent["outcome"],
  code: P2PSignalingAuditEvent["code"],
  bytes: number | null = null,
): void {
  if (!sink) return;
  try {
    sink(
      Object.freeze({
        timestamp,
        event,
        channel: P2P_SIGNALING_CHANNEL,
        role,
        outcome,
        code,
        bytes,
      }),
    );
  } catch {
    /* audit sinks must never break transport or exchange state */
  }
}
