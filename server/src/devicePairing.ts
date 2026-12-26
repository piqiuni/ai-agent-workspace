import crypto from "node:crypto";

import { db, rollbackAndRethrow } from "./db/core.js";
import {
  buildPairingTranscript,
  buildProbeTranscript,
  canonicalPairingScopeJson,
  canonicalPublicBundleJson,
  deviceKeyFingerprint,
  normalizePairingScope,
  parseDevicePublicBundle,
  transcriptHash,
  verifyEd25519Signature,
  type PairingScopeEntry,
} from "./deviceTranscript.js";

/**
 * ADR 0016 D0: persistent owner intents and device-signed redeem requests.
 *
 * A redeem creates only a `pending_owner_confirmation` request. It does not
 * authenticate the device, set a cookie, create a session, or create a device,
 * key, or grant.
 */

export const PAIRING_INTENT_TTL_MS = 10 * 60_000;
export const PAIRING_REPLAY_WINDOW_MS = 24 * 60 * 60_000;
const PAIRING_CODE_DOMAIN = Buffer.from("pairing-code/v1\0", "utf8");

export type DevicePairingState = "blocked" | "pending_confirmation";

export type DevicePairingBlockReason = "no_pending_pairing_intent";

export interface DevicePairingPending {
  code: string;
  issuedAt: number;
  expiresAt: number;
  ttlSeconds: number;
  singleUse: true;
  intentId?: string;
  requestedScope?: PairingScopeEntry[];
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

export interface CreatedPairingIntent {
  intentId: string;
  code: string;
  issuedAt: number;
  expiresAt: number;
  requestedScope: PairingScopeEntry[];
}

export type CreatePairingIntentResult =
  | { ok: true; intent: CreatedPairingIntent }
  | { ok: false; reason: "invalid_scope" | "pairing_intent_active" };

export type PairingIntentStatus = "pending" | "redeemed" | "denied" | "expired" | "burned";

export type PairingRequestStatus =
  | "pending_owner_confirmation"
  | "approved"
  | "denied"
  | "expired"
  | "burned";

interface PairingIntentRow {
  id: string;
  userId: string;
  codeHash: string;
  requestedScope: PairingScopeEntry[];
  issuedAt: number;
  expiresAt: number;
  status: PairingIntentStatus;
  redeemedAt: number | null;
  burnedAt: number | null;
}

interface PairingRequestRow {
  id: string;
  intentId: string;
  userId: string;
  publicBundleJson: string;
  keyFingerprint: string;
  requestedScope: PairingScopeEntry[];
  signature: string;
  transcriptHash: string;
  nonce: string;
  status: PairingRequestStatus;
  submittedAt: number;
  decidedAt: number | null;
}

function rowToIntent(row: Record<string, unknown>): PairingIntentRow {
  const requestedScope = normalizePairingScope(JSON.parse(String(row.requested_scope_json)));
  if (!requestedScope) throw new Error("stored pairing intent scope is invalid");
  return {
    id: String(row.id),
    userId: String(row.user_id),
    codeHash: String(row.code_hash),
    requestedScope,
    issuedAt: Number(row.issued_at),
    expiresAt: Number(row.expires_at),
    status: String(row.status) as PairingIntentStatus,
    redeemedAt: row.redeemed_at == null ? null : Number(row.redeemed_at),
    burnedAt: row.burned_at == null ? null : Number(row.burned_at),
  };
}

function rowToRequest(row: Record<string, unknown>): PairingRequestRow {
  const requestedScope = normalizePairingScope(JSON.parse(String(row.requested_scope_json)));
  if (!requestedScope) throw new Error("stored pairing request scope is invalid");
  return {
    id: String(row.id),
    intentId: String(row.intent_id),
    userId: String(row.user_id),
    publicBundleJson: String(row.public_bundle_json),
    keyFingerprint: String(row.key_fingerprint),
    requestedScope,
    signature: String(row.signature),
    transcriptHash: String(row.transcript_hash),
    nonce: String(row.nonce),
    status: String(row.status) as PairingRequestStatus,
    submittedAt: Number(row.submitted_at),
    decidedAt: row.decided_at == null ? null : Number(row.decided_at),
  };
}

export function hashPairingCode(code: string): string {
  return crypto
    .createHash("sha256")
    .update(PAIRING_CODE_DOMAIN)
    .update(code, "utf8")
    .digest("hex");
}

/** Constant-time comparison for two lowercase SHA-256 hex strings. */
export function pairingCodeHashMatches(left: string, right: string): boolean {
  const expected = Buffer.from(left, "hex");
  const actual = Buffer.from(right, "hex");
  return expected.length === 32 && actual.length === 32 && crypto.timingSafeEqual(expected, actual);
}

function descriptor(pending: DevicePairingPending | null): DevicePairingDescriptor {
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
    pending,
    blocked: pending
      ? null
      : {
          reason: "no_pending_pairing_intent",
          detail:
            "No pairing intent is pending for this user. Remote device access is not available.",
        },
    warnings: [
      "Pairing metadata is not a login. It cannot create a session, set a cookie, or grant Host access.",
      "A pending code is short-lived and single-use. Redeeming it creates only a pending owner-confirmation request.",
      "No public entrypoint or Relay is created. Exposure still depends on an operator-managed tunnel or firewall.",
      "CSRF, CSP, and the existing session cookie are unchanged; /api/auth/remote-entry remains the authoritative posture descriptor.",
    ],
  };
}

function pendingFromIntent(intent: PairingIntentRow, code: string): DevicePairingPending {
  return {
    code,
    issuedAt: intent.issuedAt,
    expiresAt: intent.expiresAt,
    ttlSeconds: Math.max(1, Math.ceil((intent.expiresAt - intent.issuedAt) / 1000)),
    singleUse: true,
    intentId: intent.id,
    requestedScope: intent.requestedScope,
  };
}

/**
 * Expiry is server-clock authoritative. An intent or pending request that has
 * crossed its TTL can never return to `pending`, even if its code is presented
 * again.
 */
export function expireElapsed(userId: string, now: number): void {
  db.prepare(
    `UPDATE pairing_requests
     SET status = 'expired', decided_at = ?
     WHERE user_id = ? AND status = 'pending_owner_confirmation'
       AND intent_id IN (
         SELECT id FROM pairing_intents
         WHERE user_id = ? AND status IN ('pending', 'redeemed') AND expires_at <= ?
       )`,
  ).run(now, userId, userId, now);
  db.prepare(
    `UPDATE pairing_intents
     SET status = 'expired', burned_at = ?
     WHERE user_id = ? AND status IN ('pending', 'redeemed') AND expires_at <= ?`,
  ).run(now, userId, now);
}

function activeIntent(userId: string, now: number): PairingIntentRow | null {
  const row = db
    .prepare(
      `SELECT * FROM pairing_intents
       WHERE user_id = ? AND status = 'pending' AND expires_at > ?
       ORDER BY issued_at DESC LIMIT 1`,
    )
    .get(userId, now) as Record<string, unknown> | undefined;
  return row ? rowToIntent(row) : null;
}

function intentByCodeHash(codeHash: string): PairingIntentRow | null {
  const row = db
    .prepare("SELECT * FROM pairing_intents WHERE code_hash = ? ORDER BY issued_at DESC LIMIT 1")
    .get(codeHash) as Record<string, unknown> | undefined;
  return row ? rowToIntent(row) : null;
}

function requestById(id: string): PairingRequestRow | null {
  const row = db.prepare("SELECT * FROM pairing_requests WHERE id = ?").get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToRequest(row) : null;
}

export function createPairingIntent(
  userId: string,
  requestedScope: unknown,
  now = Date.now(),
): CreatePairingIntentResult {
  const scope = normalizePairingScope(requestedScope);
  if (!scope) return { ok: false, reason: "invalid_scope" };

  db.exec("BEGIN IMMEDIATE");
  try {
    expireElapsed(userId, now);
    if (activeIntent(userId, now)) {
      db.exec("COMMIT");
      return { ok: false, reason: "pairing_intent_active" };
    }

    // 18 random bytes encode to 24 base64url characters. Only the hash lands
    // in SQLite; the plaintext code exists solely in this return value.
    const code = crypto.randomBytes(18).toString("base64url");
    const id = crypto.randomUUID();
    const expiresAt = now + PAIRING_INTENT_TTL_MS;
    db.prepare(
      `INSERT INTO pairing_intents
       (id, user_id, code_hash, requested_scope_json, issued_at, expires_at, status,
        redeemed_at, burned_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, NULL)`,
    ).run(id, userId, hashPairingCode(code), canonicalPairingScopeJson(scope), now, expiresAt);
    db.exec("COMMIT");
    return {
      ok: true,
      intent: { intentId: id, code, issuedAt: now, expiresAt, requestedScope: scope },
    };
  } catch (error) {
    rollbackAndRethrow(error);
  }
}

/** Read-only Settings preflight. The plaintext code is never returned here. */
export function describeDevicePairing(userId: string, now = Date.now()): DevicePairingDescriptor {
  expireElapsed(userId, now);
  const intent = activeIntent(userId, now);
  return descriptor(intent ? pendingFromIntent(intent, "") : null);
}

/** Explicitly expire any currently pending pairing intent so users can pair another device immediately. */
export function cancelActivePairingIntent(userId: string, now = Date.now()): boolean {
  db.exec("BEGIN IMMEDIATE");
  try {
    expireElapsed(userId, now);
    const info = db
      .prepare(
        `UPDATE pairing_intents
         SET status = 'expired', burned_at = ?
         WHERE user_id = ? AND status = 'pending'`,
      )
      .run(now, userId);
    db.exec("COMMIT");
    return Number(info.changes ?? 0) > 0;
  } catch (error) {
    rollbackAndRethrow(error);
  }
}

/** POST response. This is the single response that carries the plaintext code. */
export function describeCreatedPairingIntent(
  intent: CreatedPairingIntent,
  now = Date.now(),
): DevicePairingDescriptor {
  return descriptor({
    code: intent.code,
    issuedAt: intent.issuedAt,
    expiresAt: intent.expiresAt,
    ttlSeconds: Math.max(1, Math.ceil((intent.expiresAt - intent.issuedAt) / 1000)),
    singleUse: true,
    intentId: intent.intentId,
    requestedScope: intent.requestedScope,
  });
}

export interface RedeemPairingRequestInput {
  code: string;
  publicBundle: unknown;
  requestedScope: unknown;
  signature: string;
  nonce: string;
  issuedAt: number;
}

type FailureStatus = 400 | 403 | 404 | 409;

interface PairingFailure<Status extends FailureStatus> {
  ok: false;
  httpStatus: Status;
  code: string;
  error: string;
}

function rejection<Status extends FailureStatus>(
  httpStatus: Status,
  code: string,
  error: string,
): PairingFailure<Status> {
  return { ok: false, httpStatus, code, error };
}

export type RedeemPairingRequestResult =
  | {
      ok: true;
      requestId: string;
      keyFingerprint: string;
      status: "pending_owner_confirmation";
    }
  | PairingFailure<400 | 403 | 409>;

function validNonce(value: unknown): string | null {
  if (typeof value !== "string" || value.length < 16 || value.length > 128) return null;
  return /^[A-Za-z0-9._:-]+$/.test(value) ? value : null;
}

function scopeIsSubset(
  requested: readonly PairingScopeEntry[],
  permitted: readonly PairingScopeEntry[],
): boolean {
  const allowed = new Set(permitted.map((entry) => `${entry.type}\0${entry.id}`));
  return requested.every((entry) => allowed.has(`${entry.type}\0${entry.id}`));
}

export function redeemPairingRequest(
  input: RedeemPairingRequestInput,
  now = Date.now(),
): RedeemPairingRequestResult {
  if (typeof input.code !== "string" || input.code.length === 0 || input.code.length > 256) {
    return rejection(400, "pairing_code_invalid", "pairing code is missing or malformed");
  }
  const bundle = parseDevicePublicBundle(input.publicBundle);
  if (!bundle) {
    return rejection(
      400,
      "device_public_bundle_invalid",
      "public bundle must match device-public-bundle-v1",
    );
  }
  const scope = normalizePairingScope(input.requestedScope);
  if (!scope) {
    return rejection(
      400,
      "pairing_scope_invalid",
      "requested scope must contain explicit profile/provider/host objects",
    );
  }
  const nonce = validNonce(input.nonce);
  if (!nonce) {
    return rejection(400, "pairing_nonce_invalid", "nonce must be 16-128 printable characters");
  }
  if (
    !Number.isSafeInteger(input.issuedAt) ||
    input.issuedAt <= 0 ||
    Math.abs(now - input.issuedAt) > PAIRING_INTENT_TTL_MS
  ) {
    return rejection(
      400,
      "pairing_issued_at_out_of_window",
      "device issuedAt is outside the server-authoritative pairing window",
    );
  }
  if (
    typeof input.signature !== "string" ||
    input.signature.length < 80 ||
    input.signature.length > 128
  ) {
    return rejection(400, "pairing_signature_malformed", "signature is missing or malformed");
  }

  const codeHash = hashPairingCode(input.code);
  const transcript = buildPairingTranscript({
    intentCodeHash: codeHash,
    publicBundle: bundle,
    scope,
    nonce,
    issuedAt: input.issuedAt,
  });
  if (!verifyEd25519Signature(bundle.ed25519PublicKey, transcript, input.signature)) {
    return rejection(403, "pairing_signature_invalid", "device signature did not verify");
  }

  const keyFingerprint = deviceKeyFingerprint(bundle);
  const bundleJson = canonicalPublicBundleJson(bundle);
  const scopeJson = canonicalPairingScopeJson(scope);
  const transcriptDigest = transcriptHash(transcript);

  db.exec("BEGIN IMMEDIATE");
  try {
    const intent = intentByCodeHash(codeHash);
    if (!intent || !pairingCodeHashMatches(intent.codeHash, codeHash)) {
      db.exec("COMMIT");
      return rejection(403, "pairing_code_rejected", "pairing code did not match an intent");
    }
    if (intent.status === "pending" && intent.expiresAt <= now) {
      db.prepare(
        "UPDATE pairing_intents SET status = 'expired', burned_at = ? WHERE id = ? AND status = 'pending'",
      ).run(now, intent.id);
      db.exec("COMMIT");
      return rejection(409, "pairing_intent_expired", "pairing intent has expired");
    }
    if (intent.status !== "pending") {
      db.exec("COMMIT");
      return rejection(
        409,
        "pairing_intent_consumed",
        "pairing intent was already consumed and cannot be redeemed again",
      );
    }
    if (!scopeIsSubset(scope, intent.requestedScope)) {
      db.exec("COMMIT");
      return rejection(
        403,
        "pairing_scope_not_permitted",
        "requested scope is outside the owner intent scope",
      );
    }

    const cutoff = now - PAIRING_REPLAY_WINDOW_MS;
    const replay = db
      .prepare(
        `SELECT 1 FROM pairing_requests
         WHERE submitted_at >= ? AND (nonce = ? OR transcript_hash = ?)
         LIMIT 1`,
      )
      .get(cutoff, nonce, transcriptDigest);
    if (replay) {
      db.exec("COMMIT");
      return rejection(409, "pairing_replay", "nonce or transcript was already submitted");
    }

    const requestId = crypto.randomUUID();
    db.prepare(
      `INSERT INTO pairing_requests
       (id, intent_id, user_id, public_bundle_json, key_fingerprint, requested_scope_json,
        signature, transcript_hash, nonce, status, submitted_at, decided_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_owner_confirmation', ?, NULL)`,
    ).run(
      requestId,
      intent.id,
      intent.userId,
      bundleJson,
      keyFingerprint,
      scopeJson,
      input.signature,
      transcriptDigest,
      nonce,
      now,
    );
    const consumed = db
      .prepare(
        "UPDATE pairing_intents SET status = 'redeemed', redeemed_at = ? WHERE id = ? AND status = 'pending'",
      )
      .run(now, intent.id);
    if (Number(consumed.changes) !== 1) {
      throw new Error("pairing intent changed during redeem");
    }
    db.exec("COMMIT");
    return {
      ok: true,
      requestId,
      keyFingerprint,
      status: "pending_owner_confirmation",
    };
  } catch (error) {
    rollbackAndRethrow(error);
  }
}

export interface ProbePairingRequestInput {
  requestId: string;
  publicBundle: unknown;
  signature: string;
  nonce: string;
  issuedAt: number;
}

export type ProbePairingRequestResult =
  | {
      ok: true;
      requestId: string;
      status: PairingRequestStatus;
      keyFingerprint?: string;
      deviceId?: string;
    }
  | PairingFailure<400 | 403 | 404>;

/**
 * Signed status probe. A fresh probe transcript is required; the redeem
 * signature and requestId alone are not accepted.
 */
export function probePairingRequest(
  input: ProbePairingRequestInput,
  now = Date.now(),
): ProbePairingRequestResult {
  if (
    typeof input.requestId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(input.requestId)
  ) {
    return rejection(400, "pairing_request_id_invalid", "request id is malformed");
  }
  const bundle = parseDevicePublicBundle(input.publicBundle);
  if (!bundle) {
    return rejection(
      400,
      "device_public_bundle_invalid",
      "public bundle must match device-public-bundle-v1",
    );
  }
  const nonce = validNonce(input.nonce);
  if (!nonce) {
    return rejection(400, "pairing_nonce_invalid", "nonce must be 16-128 printable characters");
  }
  if (
    !Number.isSafeInteger(input.issuedAt) ||
    input.issuedAt <= 0 ||
    Math.abs(now - input.issuedAt) > PAIRING_INTENT_TTL_MS
  ) {
    return rejection(
      400,
      "pairing_issued_at_out_of_window",
      "device issuedAt is outside the server-authoritative probe window",
    );
  }
  if (
    typeof input.signature !== "string" ||
    input.signature.length < 80 ||
    input.signature.length > 128
  ) {
    return rejection(400, "pairing_signature_malformed", "signature is missing or malformed");
  }

  const transcript = buildProbeTranscript({
    requestId: input.requestId,
    publicBundle: bundle,
    nonce,
    issuedAt: input.issuedAt,
  });
  if (!verifyEd25519Signature(bundle.ed25519PublicKey, transcript, input.signature)) {
    return rejection(403, "pairing_signature_invalid", "device signature did not verify");
  }

  db.exec("BEGIN IMMEDIATE");
  try {
    const request = requestById(input.requestId);
    if (!request) {
      db.exec("COMMIT");
      return rejection(404, "pairing_request_not_found", "pairing request was not found");
    }
    if (
      request.publicBundleJson !== canonicalPublicBundleJson(bundle) ||
      request.keyFingerprint !== deviceKeyFingerprint(bundle)
    ) {
      db.exec("COMMIT");
      return rejection(403, "pairing_bundle_mismatch", "public bundle does not match the request");
    }

    expireElapsed(request.userId, now);
    const current = requestById(request.id);
    if (!current) throw new Error("pairing request disappeared during probe");
    db.exec("COMMIT");
    return {
      ok: true,
      requestId: current.id,
      status: current.status,
      keyFingerprint: current.keyFingerprint,
      deviceId: bundle.deviceId,
    };
  } catch (error) {
    rollbackAndRethrow(error);
  }
}
