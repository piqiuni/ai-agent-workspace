import crypto from "node:crypto";

/**
 * Device pairing intent metadata.
 *
 * This is not an authorization path. A pending code proves that the signed-in
 * owner asked to pair a device; it grants no session, cookie, Host access, or
 * Relay. Consuming the code is intentionally not wired to any route yet.
 */

export const PAIRING_INTENT_TTL_MS = 10 * 60_000;

export type DevicePairingState = "blocked" | "pending_confirmation";

export type DevicePairingBlockReason = "no_pending_pairing_intent";

export interface DevicePairingPending {
  code: string;
  issuedAt: number;
  expiresAt: number;
  ttlSeconds: number;
  singleUse: true;
}

export interface DevicePairingDescriptor {
  revision: "device-pairing-v1";
  readOnly: true;
  state: DevicePairingState;
  autoAuthorize: false;
  authorization: {
    status: "not_granted";
    requiresHumanConfirmation: true;
    grantsSession: false;
    grantsHostAccess: false;
  };
  sessionBoundary: {
    currentUserRequired: true;
    sessionCookie: "ch_session";
    createsSession: false;
    modifiesCookie: false;
  };
  exposure: {
    publicBindCreated: false;
    entrypoint: "none";
    relay: "not_configured";
  };
  pending: DevicePairingPending | null;
  blocked: { reason: DevicePairingBlockReason; detail: string } | null;
  warnings: string[];
}

export interface PendingPairingIntent {
  userId: string;
  code: string;
  issuedAt: number;
  expiresAt: number;
}

const pendingIntents = new Map<string, PendingPairingIntent>();

function activeIntent(userId: string, now: number): PendingPairingIntent | null {
  const entry = pendingIntents.get(userId);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    pendingIntents.delete(userId);
    return null;
  }
  return entry;
}

/**
 * Mint a short-lived single-use pending code for one owner. Returns null when
 * an unexpired intent already exists, so a caller cannot churn codes while one
 * is still pending. The caller must still be authenticated; this function does
 * not inspect or establish a session.
 */
export function createPairingIntent(
  userId: string,
  now = Date.now(),
  ttlMs = PAIRING_INTENT_TTL_MS,
): PendingPairingIntent | null {
  if (!userId) return null;
  if (activeIntent(userId, now)) return null;

  const ttl = Math.max(1, Math.floor(ttlMs));
  const intent: PendingPairingIntent = {
    userId,
    code: crypto.randomBytes(18).toString("base64url"),
    issuedAt: now,
    expiresAt: now + ttl,
  };
  pendingIntents.set(userId, intent);
  return intent;
}

export function describeDevicePairing(
  userId: string,
  now = Date.now(),
): DevicePairingDescriptor {
  const pending = activeIntent(userId, now);

  return {
    revision: "device-pairing-v1",
    readOnly: true,
    state: pending ? "pending_confirmation" : "blocked",
    autoAuthorize: false,
    authorization: {
      status: "not_granted",
      requiresHumanConfirmation: true,
      grantsSession: false,
      grantsHostAccess: false,
    },
    sessionBoundary: {
      currentUserRequired: true,
      sessionCookie: "ch_session",
      createsSession: false,
      modifiesCookie: false,
    },
    exposure: {
      publicBindCreated: false,
      entrypoint: "none",
      relay: "not_configured",
    },
    pending: pending
      ? {
          code: pending.code,
          issuedAt: pending.issuedAt,
          expiresAt: pending.expiresAt,
          ttlSeconds: Math.max(1, Math.ceil((pending.expiresAt - pending.issuedAt) / 1000)),
          singleUse: true,
        }
      : null,
    blocked: pending
      ? null
      : {
          reason: "no_pending_pairing_intent",
          detail:
            "No pairing intent is pending for this user. Remote device access is not available.",
        },
    warnings: [
      "Pairing metadata is not a login. It cannot create a session, set a cookie, or grant Host access.",
      "A pending code is short-lived and single-use. No route consumes it as an authorization grant in this slice.",
      "No public entrypoint or Relay is created. Exposure still depends on an operator-managed tunnel or firewall.",
      "CSRF, CSP, and the existing session cookie are unchanged; /api/auth/remote-entry remains the authoritative posture descriptor.",
    ],
  };
}

/**
 * Consume a pending code exactly once. This only retires the intent; it does
 * not authenticate the caller, mint a session, or grant any Host capability.
 */
export function consumePairingIntent(
  userId: string,
  code: string,
  now = Date.now(),
): boolean {
  const entry = pendingIntents.get(userId);
  if (!entry || entry.code !== code || entry.expiresAt <= now) return false;
  pendingIntents.delete(userId);
  return true;
}
