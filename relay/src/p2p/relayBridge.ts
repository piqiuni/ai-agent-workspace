import { emitP2PSignalingAudit, type P2PSignalingAuditSink } from "./audit.js";
import {
  decodeRelayP2PSignalingFrame,
  encodeRelayP2PSignalingReject,
} from "./channelFrame.js";
import {
  RelayP2PSignalingRejectCode,
  type P2PRole,
  type RelayP2PSignalingRejectCodeValue,
} from "./constants.js";
import {
  RelayP2PSignalingQuota,
  type RelayP2PSignalingLimits,
} from "./relayQuota.js";

export type RelayP2PSignalingDelivery =
  | "queued"
  | "closed"
  | "slow_consumer"
  | "too_large"
  | "invalid"
  | "offline";

export type RelayP2PSignalingHandleResult =
  | { readonly kind: "data" }
  | { readonly kind: "handled" }
  | { readonly kind: "reject"; readonly frame: Buffer };

export interface RelayP2PSignalingBridgeOptions {
  readonly enabled?: boolean;
  readonly limits?: Partial<RelayP2PSignalingLimits>;
  readonly audit?: P2PSignalingAuditSink;
  readonly now?: () => number;
}

export interface RelayP2PSignalingBridgeStats {
  readonly frames: number;
  readonly bytes: number;
  readonly rejected: number;
}

/**
 * Relay-side adapter for the opaque signaling subchannel. It inspects only
 * the fixed outer header, authenticated role, route quota, and payload length.
 */
export class RelayP2PSignalingBridge {
  readonly #enabled: boolean;
  readonly #quota: RelayP2PSignalingQuota;
  readonly #audit: P2PSignalingAuditSink | undefined;
  readonly #now: () => number;
  #frames = 0;
  #bytes = 0;
  #rejected = 0;

  constructor(options: RelayP2PSignalingBridgeOptions = {}) {
    this.#enabled = options.enabled ?? true;
    this.#quota = new RelayP2PSignalingQuota(options.limits);
    this.#audit = options.audit;
    this.#now = options.now ?? Date.now;
  }

  handle(
    frame: Buffer,
    authenticatedRole: P2PRole | null,
    routeId: string | null,
    deliver: () => RelayP2PSignalingDelivery,
  ): RelayP2PSignalingHandleResult {
    if (!this.#enabled) return { kind: "data" };
    const decoded = decodeRelayP2PSignalingFrame(frame);
    if (decoded.kind === "data") return { kind: "data" };
    const role = authenticatedRole ?? "gateway";
    if (decoded.kind === "invalid") {
      const auditCode =
        decoded.reason === "version_invalid"
          ? "version_invalid"
          : decoded.reason === "payload_too_large"
            ? "frame_too_large"
            : "invalid_frame";
      return this.#reject(
        role,
        decoded.reason === "payload_too_large"
          ? RelayP2PSignalingRejectCode.FrameTooLarge
          : RelayP2PSignalingRejectCode.InvalidFrame,
        auditCode,
      );
    }
    if (decoded.kind === "reject") {
      return this.#reject(
        role,
        RelayP2PSignalingRejectCode.InvalidFrame,
        "invalid_frame",
      );
    }
    if (!authenticatedRole || decoded.role !== authenticatedRole) {
      return this.#reject(
        role,
        RelayP2PSignalingRejectCode.RoleMismatch,
        "role_mismatch",
      );
    }
    if (!routeId) {
      return this.#reject(
        role,
        RelayP2PSignalingRejectCode.InvalidFrame,
        "invalid_frame",
      );
    }
    const quota = this.#quota.consume(routeId, decoded.payloadLength, this.#now());
    if (!quota.allowed) {
      return this.#reject(
        role,
        RelayP2PSignalingRejectCode.QuotaExceeded,
        quota.reason === "frame_quota"
          ? "rate_limited"
          : quota.reason === "byte_quota"
            ? "byte_quota"
            : "capacity",
      );
    }
    let delivered: RelayP2PSignalingDelivery;
    try {
      delivered = deliver();
    } catch {
      delivered = "closed";
    }
    if (delivered === "queued") {
      this.#frames += 1;
      this.#bytes += decoded.payloadLength;
      emitP2PSignalingAudit(
        this.#audit,
        this.#now(),
        "p2p_signaling_forwarded",
        authenticatedRole,
        "success",
        "ok",
        decoded.payloadLength,
      );
      return { kind: "handled" };
    }
    const reject =
      delivered === "too_large"
        ? { code: RelayP2PSignalingRejectCode.FrameTooLarge, audit: "frame_too_large" as const }
        : delivered === "invalid"
          ? { code: RelayP2PSignalingRejectCode.InvalidFrame, audit: "invalid_frame" as const }
          : delivered === "slow_consumer"
            ? { code: RelayP2PSignalingRejectCode.ServiceUnavailable, audit: "capacity" as const }
            : {
                code: RelayP2PSignalingRejectCode.CounterpartOffline,
                audit: "counterpart_offline" as const,
              };
    return this.#reject(role, reject.code, reject.audit);
  }

  release(routeId: string): void {
    this.#quota.release(routeId);
  }

  stats(): RelayP2PSignalingBridgeStats {
    return Object.freeze({
      frames: this.#frames,
      bytes: this.#bytes,
      rejected: this.#rejected,
    });
  }

  #reject(
    role: P2PRole,
    code: RelayP2PSignalingRejectCodeValue,
    auditCode: Parameters<typeof emitP2PSignalingAudit>[5],
  ): RelayP2PSignalingHandleResult {
    this.#rejected += 1;
    emitP2PSignalingAudit(
      this.#audit,
      this.#now(),
      "p2p_signaling_rejected",
      role,
      "denied",
      auditCode,
    );
    return { kind: "reject", frame: encodeRelayP2PSignalingReject(role, code) };
  }
}
