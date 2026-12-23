import { emitP2PSignalingAudit, type P2PSignalingAuditSink } from "./audit.js";
import {
  decodeRelayP2PSignalingFrame,
  encodeRelayP2PSignalingReject,
  looksLikeRelayP2PSignalingFrame,
} from "./channelFrame.js";
import {
  P2P_SIGNALING_HEADER_BYTES,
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

interface RejectBucket {
  tokens: number;
  lastRefill: number;
  lastUsed: number;
}

const REJECT_EVENTS_PER_WINDOW = 4;
const REJECT_WINDOW_MS = 15_000;

/**
 * Relay-side adapter for the opaque signaling subchannel. It inspects only
 * the fixed outer header, authenticated role, route quota, and payload length.
 * Every signaling-shaped attempt is charged before decoding; reject frames and
 * audit events share a small per-route amplification budget.
 */
export class RelayP2PSignalingBridge {
  readonly #enabled: boolean;
  readonly #quota: RelayP2PSignalingQuota;
  readonly #audit: P2PSignalingAuditSink | undefined;
  readonly #now: () => number;
  readonly #rejectBuckets = new Map<string, RejectBucket>();
  #frames = 0;
  #bytes = 0;
  #rejected = 0;

  constructor(options: RelayP2PSignalingBridgeOptions = {}) {
    this.#enabled = options.enabled ?? true;
    this.#quota = new RelayP2PSignalingQuota(options.limits);
    this.#audit = options.audit;
    this.#now = options.now ?? Date.now;
  }

  get enabled(): boolean {
    return this.#enabled;
  }

  handle(
    frame: Buffer,
    authenticatedRole: P2PRole | null,
    routeId: string | null,
    deliver: () => RelayP2PSignalingDelivery,
  ): RelayP2PSignalingHandleResult {
    if (!this.#enabled) return { kind: "data" };
    if (!looksLikeRelayP2PSignalingFrame(frame)) return { kind: "data" };
    const now = this.#now();
    const role = authenticatedRole ?? "gateway";
    if (!routeId) {
      return this.#reject(
        role,
        RelayP2PSignalingRejectCode.InvalidFrame,
        "invalid_frame",
        null,
        now,
      );
    }
    const chargedBytes = Math.max(1, frame.byteLength - P2P_SIGNALING_HEADER_BYTES);
    const quota = this.#quota.consume(routeId, chargedBytes, now);
    if (!quota.allowed) {
      return this.#reject(
        role,
        RelayP2PSignalingRejectCode.QuotaExceeded,
        quota.reason === "frame_quota"
          ? "rate_limited"
          : quota.reason === "byte_quota"
            ? "byte_quota"
            : "capacity",
        routeId,
        now,
      );
    }
    const decoded = decodeRelayP2PSignalingFrame(frame);
    if (decoded.kind === "data") return { kind: "data" };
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
        routeId,
        now,
      );
    }
    if (decoded.kind === "reject") {
      return this.#reject(
        role,
        RelayP2PSignalingRejectCode.InvalidFrame,
        "invalid_frame",
        routeId,
        now,
      );
    }
    if (!authenticatedRole || decoded.role !== authenticatedRole) {
      return this.#reject(
        role,
        RelayP2PSignalingRejectCode.RoleMismatch,
        "role_mismatch",
        routeId,
        now,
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
        now,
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
    return this.#reject(role, reject.code, reject.audit, routeId, now);
  }

  release(routeId: string): void {
    this.#quota.release(routeId);
    this.#rejectBuckets.delete(routeId);
  }

  stats(): RelayP2PSignalingBridgeStats {
    return Object.freeze({
      frames: this.#frames,
      bytes: this.#bytes,
      rejected: this.#rejected,
    });
  }

  #allowReject(routeId: string | null, now: number): boolean {
    const key = routeId ?? "\0unattached";
    let bucket = this.#rejectBuckets.get(key);
    if (!bucket) {
      if (this.#rejectBuckets.size >= this.#quota.limits.maxRoutes) {
        let oldestKey: string | null = null;
        let oldestUsed = Number.POSITIVE_INFINITY;
        for (const [candidateKey, candidate] of this.#rejectBuckets) {
          if (candidate.lastUsed < oldestUsed) {
            oldestUsed = candidate.lastUsed;
            oldestKey = candidateKey;
          }
        }
        if (oldestKey !== null) this.#rejectBuckets.delete(oldestKey);
      }
      bucket = { tokens: REJECT_EVENTS_PER_WINDOW, lastRefill: now, lastUsed: now };
      this.#rejectBuckets.set(key, bucket);
    } else {
      const elapsed = Math.max(0, now - bucket.lastRefill);
      bucket.tokens = Math.min(
        REJECT_EVENTS_PER_WINDOW,
        bucket.tokens + (elapsed / REJECT_WINDOW_MS) * REJECT_EVENTS_PER_WINDOW,
      );
      bucket.lastRefill = now;
    }
    bucket.lastUsed = now;
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }

  #reject(
    role: P2PRole,
    code: RelayP2PSignalingRejectCodeValue,
    auditCode: Parameters<typeof emitP2PSignalingAudit>[5],
    routeId: string | null,
    now: number,
  ): RelayP2PSignalingHandleResult {
    this.#rejected += 1;
    if (!this.#allowReject(routeId, now)) return { kind: "handled" };
    emitP2PSignalingAudit(
      this.#audit,
      now,
      "p2p_signaling_rejected",
      role,
      "denied",
      auditCode,
    );
    return { kind: "reject", frame: encodeRelayP2PSignalingReject(role, code) };
  }
}
