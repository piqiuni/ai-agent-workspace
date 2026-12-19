import {
  isNotificationTargetId,
  parsePushEnvelope,
  type OpaquePushEnvelope,
} from "./contracts";
import {
  parseOpaqueDeepLink,
  type OpaqueDeepLinkPolicy,
} from "./deepLink";

export type ConnectionPhase =
  | "unpaired"
  | "connecting"
  | "authenticating"
  | "ready"
  | "reconnecting"
  | "offline"
  | "revoked"
  | "incompatible";

export interface NotificationConnectionSnapshot {
  readonly phase: ConnectionPhase;
  readonly authenticated: boolean;
  readonly deviceStatus: "active" | "revoked" | "unknown";
}

export type ResolvedNotificationTarget =
  | { readonly kind: "inbox_item"; readonly id: string }
  | { readonly kind: "session"; readonly id: string };

export type PushTargetResolution =
  | { readonly status: "resolved"; readonly target: ResolvedNotificationTarget }
  | {
      readonly status: "expired" | "not_found" | "forbidden" | "revoked" | "unavailable";
    };

export type ResolvePushTarget = (targetHandle: string) => Promise<PushTargetResolution>;

export interface NotificationEntry {
  readonly data: unknown;
  readonly deepLink?: string;
}

export type NotificationOpenResult =
  | {
      readonly kind: "navigate";
      readonly deliveryId: string;
      readonly target: ResolvedNotificationTarget;
    }
  | {
      readonly kind: "needs_authentication";
      readonly deliveryId: string | null;
      readonly reason:
        | "connection_not_ready"
        | "not_authenticated"
        | "device_revoked"
        | "device_status_unknown"
        | "target_revoked";
    }
  | {
      readonly kind: "fallback_inbox";
      readonly deliveryId: string | null;
      readonly reason:
        | "invalid_envelope"
        | "invalid_deep_link"
        | "deep_link_mismatch"
        | "target_expired"
        | "target_not_found"
        | "target_forbidden"
        | "target_unavailable"
        | "resolver_failed"
        | "invalid_target";
    };

function validResolvedTarget(value: unknown): value is ResolvedNotificationTarget {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const target = value as Record<string, unknown>;
  return (
    (target.kind === "inbox_item" || target.kind === "session") &&
    isNotificationTargetId(target.id) &&
    Object.keys(target).every((key) => key === "kind" || key === "id")
  );
}

/**
 * Navigation-only entrypoint. It cannot approve, retry, send or mutate. A
 * notification tap is allowed to resolve an opaque handle only after the
 * current connection and device state are authenticated.
 */
export async function openNotificationEntry(
  entry: NotificationEntry,
  connection: NotificationConnectionSnapshot,
  resolveTarget: ResolvePushTarget,
  deepLinkPolicy?: OpaqueDeepLinkPolicy,
): Promise<NotificationOpenResult> {
  const parsedEnvelope = parsePushEnvelope(entry.data);
  if (!parsedEnvelope.ok) {
    return {
      kind: "fallback_inbox",
      deliveryId: null,
      reason: "invalid_envelope",
    };
  }
  const envelope: OpaquePushEnvelope = parsedEnvelope.envelope;

  if (entry.deepLink !== undefined) {
    const parsedLink = parseOpaqueDeepLink(entry.deepLink, deepLinkPolicy);
    if (!parsedLink.ok) {
      return {
        kind: "fallback_inbox",
        deliveryId: envelope.deliveryId,
        reason: "invalid_deep_link",
      };
    }
    if (parsedLink.targetHandle !== envelope.targetHandle) {
      return {
        kind: "fallback_inbox",
        deliveryId: envelope.deliveryId,
        reason: "deep_link_mismatch",
      };
    }
  }

  if (connection.deviceStatus === "revoked") {
    return {
      kind: "needs_authentication",
      deliveryId: envelope.deliveryId,
      reason: "device_revoked",
    };
  }
  if (connection.deviceStatus !== "active") {
    return {
      kind: "needs_authentication",
      deliveryId: envelope.deliveryId,
      reason: "device_status_unknown",
    };
  }
  if (connection.phase !== "ready") {
    return {
      kind: "needs_authentication",
      deliveryId: envelope.deliveryId,
      reason: "connection_not_ready",
    };
  }
  if (!connection.authenticated) {
    return {
      kind: "needs_authentication",
      deliveryId: envelope.deliveryId,
      reason: "not_authenticated",
    };
  }

  let resolution: PushTargetResolution;
  try {
    resolution = await resolveTarget(envelope.targetHandle);
  } catch {
    return {
      kind: "fallback_inbox",
      deliveryId: envelope.deliveryId,
      reason: "resolver_failed",
    };
  }
  if (resolution.status === "revoked") {
    return {
      kind: "needs_authentication",
      deliveryId: envelope.deliveryId,
      reason: "target_revoked",
    };
  }
  if (resolution.status !== "resolved") {
    const reason =
      resolution.status === "expired"
        ? "target_expired"
        : resolution.status === "not_found"
          ? "target_not_found"
          : resolution.status === "forbidden"
            ? "target_forbidden"
            : "target_unavailable";
    return {
      kind: "fallback_inbox",
      deliveryId: envelope.deliveryId,
      reason,
    };
  }
  if (!validResolvedTarget(resolution.target)) {
    return {
      kind: "fallback_inbox",
      deliveryId: envelope.deliveryId,
      reason: "invalid_target",
    };
  }
  return {
    kind: "navigate",
    deliveryId: envelope.deliveryId,
    target: Object.freeze({
      kind: resolution.target.kind,
      id: resolution.target.id,
    }),
  };
}
