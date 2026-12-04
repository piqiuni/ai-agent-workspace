import crypto from "node:crypto";

import { PROVIDER_IDS } from "./contracts.js";
import { db, getHost } from "./db.js";
import { rollbackAndRethrow } from "./db/core.js";
import { profileExistsForUser } from "./db/profiles.js";
import { expireElapsed } from "./devicePairing.js";
import {
  canonicalPairingScopeJson,
  canonicalPublicBundleJson,
  normalizePairingScope,
  parseDevicePublicBundle,
  type PairingScopeEntry,
} from "./deviceTranscript.js";

/**
 * ADR 0016 D1: owner approval, devices, grants, revocation, and append-only
 * audit. A device grant is never a session, cookie, or SecretBundle.
 */

export const PENDING_PAIRING_REQUEST_LIMIT = 50;
export const DEVICE_AUDIT_LIMIT = 100;

export type DeviceStatus = "active" | "revoked";
export type DeviceAuditAction =
  | "approve"
  | "deny"
  | "revoke"
  | "secret_bundle_create"
  | "secret_bundle_fetch"
  | "secret_bundle_rekey"
  | "secret_bundle_rejected";
export type DeviceAuditResult =
  | "approved"
  | "denied"
  | "revoked"
  | "created"
  | "fetched"
  | "rekeyed"
  | "rejected";

export interface PendingPairingRequest {
  id: string;
  status: "pending_owner_confirmation";
  deviceId: string;
  keyFingerprint: string;
  displayLabel: string;
  requestedScope: PairingScopeEntry[];
  submittedAt: number;
  expiresAt: number;
}

export interface DeviceKeyView {
  alg: string;
  keyEpoch: number;
  createdAt: number;
  revokedAt: number | null;
}

export interface DeviceGrantView {
  id: string;
  scopeType: PairingScopeEntry["type"];
  scopeId: string;
  createdAt: number;
  revokedAt: number | null;
}

export interface DeviceView {
  id: string;
  keyFingerprint: string;
  displayLabel: string;
  status: DeviceStatus;
  createdAt: number;
  revokedAt: number | null;
  key: DeviceKeyView | null;
  grants: DeviceGrantView[];
}

export interface DeviceAuditView {
  id: string;
  actorUserId: string;
  deviceId: string;
  requestId: string | null;
  action: DeviceAuditAction;
  scope: PairingScopeEntry[];
  result: DeviceAuditResult;
  at: number;
}

export interface DeviceList {
  devices: DeviceView[];
  audit: DeviceAuditView[];
  auditLimit: number;
}

interface PairingRequestRow {
  id: string;
  intentId: string;
  userId: string;
  deviceId: string;
  keyFingerprint: string;
  bundleJson: string;
  keyEpoch: number;
  alg: string;
  requestedScope: PairingScopeEntry[];
  status: string;
  submittedAt: number;
  decidedAt: number | null;
  intentStatus: string;
  intentExpiresAt: number;
}

type FailureStatus = 400 | 403 | 404 | 409;

export interface RegistryFailure<Status extends FailureStatus> {
  ok: false;
  httpStatus: Status;
  code: string;
  error: string;
}

function rejection<Status extends FailureStatus>(
  httpStatus: Status,
  code: string,
  error: string,
): RegistryFailure<Status> {
  return { ok: false, httpStatus, code, error };
}

function defaultDisplayLabel(keyFingerprint: string): string {
  return `Device ${keyFingerprint.slice(0, 12)}`;
}

function storedScope(json: unknown): PairingScopeEntry[] {
  const scope = normalizePairingScope(JSON.parse(String(json)));
  if (!scope) throw new Error("stored pairing scope is invalid");
  return scope;
}

function readPairingRequest(id: string): PairingRequestRow | null {
  const row = db
    .prepare(
      `SELECT request.*, intent.status AS intent_status, intent.expires_at AS intent_expires_at
       FROM pairing_requests AS request
       JOIN pairing_intents AS intent ON intent.id = request.intent_id
       WHERE request.id = ?`,
    )
    .get(id) as Record<string, unknown> | undefined;
  if (!row) return null;
  const bundle = parseDevicePublicBundle(JSON.parse(String(row.public_bundle_json)));
  if (!bundle) throw new Error("stored device public bundle is invalid");
  return {
    id: String(row.id),
    intentId: String(row.intent_id),
    userId: String(row.user_id),
    deviceId: bundle.deviceId,
    keyFingerprint: String(row.key_fingerprint),
    bundleJson: canonicalPublicBundleJson(bundle),
    keyEpoch: bundle.keyEpoch,
    alg: bundle.signingAlgorithm,
    requestedScope: storedScope(row.requested_scope_json),
    status: String(row.status),
    submittedAt: Number(row.submitted_at),
    decidedAt: row.decided_at == null ? null : Number(row.decided_at),
    intentStatus: String(row.intent_status),
    intentExpiresAt: Number(row.intent_expires_at),
  };
}

function expirePairingRequest(request: PairingRequestRow, now: number): void {
  db.prepare(
    `UPDATE pairing_requests SET status = 'expired', decided_at = ?
     WHERE id = ? AND status = 'pending_owner_confirmation'`,
  ).run(now, request.id);
  db.prepare(
    `UPDATE pairing_intents SET status = 'expired', burned_at = ?
     WHERE id = ? AND status IN ('pending', 'redeemed')`,
  ).run(now, request.intentId);
}

function burnIntent(request: PairingRequestRow, now: number): void {
  const result = db
    .prepare(
      `UPDATE pairing_intents SET status = 'burned', burned_at = ?
       WHERE id = ? AND status = 'redeemed'`,
    )
    .run(now, request.intentId);
  if (Number(result.changes) !== 1) {
    throw new Error("pairing intent changed during owner decision");
  }
}

function subsetOf(
  approved: readonly PairingScopeEntry[],
  requested: readonly PairingScopeEntry[],
): boolean {
  const requestedKeys = new Set(requested.map((entry) => `${entry.type}\0${entry.id}`));
  return approved.every((entry) => requestedKeys.has(`${entry.type}\0${entry.id}`));
}

/**
 * Provider grants name a known adapter, while Host and ProfileV1 grants must
 * resolve inside the acting owner's persisted rows.
 */
function scopeObjectExists(userId: string, entry: PairingScopeEntry): boolean {
  if (entry.type === "host") return getHost(userId, entry.id) !== null;
  if (entry.type === "provider") return (PROVIDER_IDS as readonly string[]).includes(entry.id);
  if (entry.type === "profile") return profileExistsForUser(userId, entry.id);
  return false;
}

function insertGrant(
  deviceId: string,
  userId: string,
  entry: PairingScopeEntry,
  now: number,
): void {
  db.prepare(
    `INSERT INTO device_grants
     (id, device_id, user_id, scope_type, scope_id, created_at, revoked_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL)`,
  ).run(crypto.randomUUID(), deviceId, userId, entry.type, entry.id, now);
}

function insertAudit(input: {
  actorUserId: string;
  deviceId: string;
  requestId: string | null;
  action: DeviceAuditAction;
  scope: readonly PairingScopeEntry[];
  result: DeviceAuditResult;
  at: number;
}): void {
  db.prepare(
    `INSERT INTO device_audit
     (id, actor_user_id, device_id, request_id, action, scope_json, result, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    crypto.randomUUID(),
    input.actorUserId,
    input.deviceId,
    input.requestId,
    input.action,
    canonicalPairingScopeJson(input.scope),
    input.result,
    input.at,
  );
}

/** Current owner's bounded pending approvals. No code, nonce, or signature. */
export function listPendingPairingRequests(
  userId: string,
  now = Date.now(),
): PendingPairingRequest[] {
  expireElapsed(userId, now);
  const rows = db
    .prepare(
      `SELECT request.*, intent.expires_at AS intent_expires_at
       FROM pairing_requests AS request
       JOIN pairing_intents AS intent ON intent.id = request.intent_id
       WHERE request.user_id = ? AND request.status = 'pending_owner_confirmation'
         AND intent.status = 'redeemed' AND intent.expires_at > ?
       ORDER BY request.submitted_at DESC, request.id DESC
       LIMIT ?`,
    )
    .all(userId, now, PENDING_PAIRING_REQUEST_LIMIT) as Record<string, unknown>[];
  return rows.map((row) => {
    const bundle = parseDevicePublicBundle(JSON.parse(String(row.public_bundle_json)));
    if (!bundle) throw new Error("stored device public bundle is invalid");
    const keyFingerprint = String(row.key_fingerprint);
    return {
      id: String(row.id),
      status: "pending_owner_confirmation",
      deviceId: bundle.deviceId,
      keyFingerprint,
      displayLabel: defaultDisplayLabel(keyFingerprint),
      requestedScope: storedScope(row.requested_scope_json),
      submittedAt: Number(row.submitted_at),
      expiresAt: Number(row.intent_expires_at),
    };
  });
}

export interface ApprovePairingRequestInput {
  requestId: string;
  actorUserId: string;
  approvedScope: unknown;
  now?: number;
}

export type ApprovePairingRequestResult =
  | {
      ok: true;
      requestId: string;
      status: "approved";
      deviceId: string;
      keyFingerprint: string;
      approvedScope: PairingScopeEntry[];
      decidedAt: number;
    }
  | RegistryFailure<400 | 403 | 404 | 409>;

export function approvePairingRequest(
  input: ApprovePairingRequestInput,
): ApprovePairingRequestResult {
  const now = input.now ?? Date.now();
  const approvedScope = normalizePairingScope(input.approvedScope);
  if (!approvedScope) {
    return rejection(
      400,
      "pairing_scope_invalid",
      "approved scope must contain explicit profile/provider/host objects",
    );
  }

  db.exec("BEGIN IMMEDIATE");
  try {
    const request = readPairingRequest(input.requestId);
    if (!request) {
      db.exec("COMMIT");
      return rejection(404, "pairing_request_not_found", "pairing request was not found");
    }
    if (request.userId !== input.actorUserId) {
      db.exec("COMMIT");
      return rejection(
        403,
        "pairing_request_forbidden",
        "pairing request belongs to another owner",
      );
    }
    if (request.status === "pending_owner_confirmation" && request.intentExpiresAt <= now) {
      expirePairingRequest(request, now);
      db.exec("COMMIT");
      return rejection(409, "pairing_request_expired", "pairing request has expired");
    }
    if (request.status !== "pending_owner_confirmation" || request.intentStatus !== "redeemed") {
      db.exec("COMMIT");
      return rejection(
        409,
        "pairing_request_not_pending",
        "pairing request is no longer awaiting owner confirmation",
      );
    }
    if (!subsetOf(approvedScope, request.requestedScope)) {
      db.exec("COMMIT");
      return rejection(
        403,
        "pairing_scope_not_subset",
        "approved scope must be a subset of the requested scope",
      );
    }
    if (!approvedScope.every((entry) => scopeObjectExists(request.userId, entry))) {
      db.exec("COMMIT");
      return rejection(
        409,
        "device_scope_object_missing",
        "approved scope contains an object that does not exist for this owner",
      );
    }

    const existingDevice = db
      .prepare("SELECT id FROM devices WHERE id = ?")
      .get(request.deviceId);
    const activeFingerprint = db
      .prepare(
        `SELECT id FROM devices
         WHERE user_id = ? AND key_fingerprint = ? AND status = 'active'`,
      )
      .get(request.userId, request.keyFingerprint);
    if (existingDevice || activeFingerprint) {
      db.exec("COMMIT");
      return rejection(
        409,
        "device_identity_conflict",
        "device identity or active key fingerprint is already registered",
      );
    }

    const displayLabel = defaultDisplayLabel(request.keyFingerprint);
    db.prepare(
      `INSERT INTO devices
       (id, user_id, key_fingerprint, display_label, status, created_at, revoked_at)
       VALUES (?, ?, ?, ?, 'active', ?, NULL)`,
    ).run(
      request.deviceId,
      request.userId,
      request.keyFingerprint,
      displayLabel,
      now,
    );
    db.prepare(
      `INSERT INTO device_keys
       (id, device_id, alg, public_key, key_fingerprint, key_epoch, created_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
    ).run(
      crypto.randomUUID(),
      request.deviceId,
      request.alg,
      request.bundleJson,
      request.keyFingerprint,
      request.keyEpoch,
      now,
    );
    for (const entry of approvedScope) {
      insertGrant(request.deviceId, request.userId, entry, now);
    }
    insertAudit({
      actorUserId: input.actorUserId,
      deviceId: request.deviceId,
      requestId: request.id,
      action: "approve",
      scope: approvedScope,
      result: "approved",
      at: now,
    });

    const decided = db
      .prepare(
        `UPDATE pairing_requests SET status = 'approved', decided_at = ?
         WHERE id = ? AND status = 'pending_owner_confirmation'`,
      )
      .run(now, request.id);
    if (Number(decided.changes) !== 1) {
      throw new Error("pairing request changed during approval");
    }
    burnIntent(request, now);
    db.exec("COMMIT");
    return {
      ok: true,
      requestId: request.id,
      status: "approved",
      deviceId: request.deviceId,
      keyFingerprint: request.keyFingerprint,
      approvedScope,
      decidedAt: now,
    };
  } catch (error) {
    rollbackAndRethrow(error);
  }
}

export interface DenyPairingRequestInput {
  requestId: string;
  actorUserId: string;
  now?: number;
}

export type DenyPairingRequestResult =
  | { ok: true; requestId: string; status: "denied"; decidedAt: number }
  | RegistryFailure<403 | 404 | 409>;

export function denyPairingRequest(input: DenyPairingRequestInput): DenyPairingRequestResult {
  const now = input.now ?? Date.now();
  db.exec("BEGIN IMMEDIATE");
  try {
    const request = readPairingRequest(input.requestId);
    if (!request) {
      db.exec("COMMIT");
      return rejection(404, "pairing_request_not_found", "pairing request was not found");
    }
    if (request.userId !== input.actorUserId) {
      db.exec("COMMIT");
      return rejection(
        403,
        "pairing_request_forbidden",
        "pairing request belongs to another owner",
      );
    }
    if (request.status === "pending_owner_confirmation" && request.intentExpiresAt <= now) {
      expirePairingRequest(request, now);
      db.exec("COMMIT");
      return rejection(409, "pairing_request_expired", "pairing request has expired");
    }
    if (request.status !== "pending_owner_confirmation" || request.intentStatus !== "redeemed") {
      db.exec("COMMIT");
      return rejection(
        409,
        "pairing_request_not_pending",
        "pairing request is no longer awaiting owner confirmation",
      );
    }

    insertAudit({
      actorUserId: input.actorUserId,
      deviceId: request.deviceId,
      requestId: request.id,
      action: "deny",
      scope: request.requestedScope,
      result: "denied",
      at: now,
    });
    const decided = db
      .prepare(
        `UPDATE pairing_requests SET status = 'denied', decided_at = ?
         WHERE id = ? AND status = 'pending_owner_confirmation'`,
      )
      .run(now, request.id);
    if (Number(decided.changes) !== 1) {
      throw new Error("pairing request changed during denial");
    }
    burnIntent(request, now);
    db.exec("COMMIT");
    return { ok: true, requestId: request.id, status: "denied", decidedAt: now };
  } catch (error) {
    rollbackAndRethrow(error);
  }
}

export interface RevokeDeviceInput {
  deviceId: string;
  actorUserId: string;
  now?: number;
}

export type RevokeDeviceResult =
  | {
      ok: true;
      deviceId: string;
      status: "revoked";
      revokedAt: number;
      grantsRevoked: number;
    }
  | RegistryFailure<404>;

export function revokeDevice(input: RevokeDeviceInput): RevokeDeviceResult {
  const now = input.now ?? Date.now();
  db.exec("BEGIN IMMEDIATE");
  try {
    const row = db
      .prepare("SELECT * FROM devices WHERE id = ? AND user_id = ?")
      .get(input.deviceId, input.actorUserId) as Record<string, unknown> | undefined;
    if (!row) {
      db.exec("COMMIT");
      return rejection(404, "device_not_found", "device was not found for this owner");
    }

    if (String(row.status) === "active") {
      const activeGrants = db
        .prepare(
          `SELECT scope_type, scope_id FROM device_grants
           WHERE device_id = ? AND revoked_at IS NULL
           ORDER BY scope_type, scope_id`,
        )
        .all(input.deviceId) as Record<string, unknown>[];
      const scope = activeGrants.map((grant) => ({
        type: String(grant.scope_type) as PairingScopeEntry["type"],
        id: String(grant.scope_id),
      }));
      const revoked = db
        .prepare(
          `UPDATE devices SET status = 'revoked', revoked_at = ?
           WHERE id = ? AND user_id = ? AND status = 'active'`,
        )
        .run(now, input.deviceId, input.actorUserId);
      if (Number(revoked.changes) !== 1) {
        throw new Error("device changed during revocation");
      }
      db.prepare(
        `UPDATE device_grants SET revoked_at = ?
         WHERE device_id = ? AND revoked_at IS NULL`,
      ).run(now, input.deviceId);
      insertAudit({
        actorUserId: input.actorUserId,
        deviceId: input.deviceId,
        requestId: null,
        action: "revoke",
        scope,
        result: "revoked",
        at: now,
      });
    }

    const grants = db
      .prepare(
        `SELECT COUNT(*) AS count FROM device_grants
         WHERE device_id = ? AND revoked_at IS NOT NULL`,
      )
      .get(input.deviceId) as { count: number };
    const current = db
      .prepare("SELECT revoked_at FROM devices WHERE id = ? AND user_id = ?")
      .get(input.deviceId, input.actorUserId) as { revoked_at: number } | undefined;
    if (!current || current.revoked_at == null) {
      throw new Error("revoked device lost its terminal timestamp");
    }
    db.exec("COMMIT");
    return {
      ok: true,
      deviceId: input.deviceId,
      status: "revoked",
      revokedAt: Number(current.revoked_at),
      grantsRevoked: Number(grants.count),
    };
  } catch (error) {
    rollbackAndRethrow(error);
  }
}

function auditScope(json: unknown): PairingScopeEntry[] {
  try {
    return normalizePairingScope(JSON.parse(String(json))) ?? [];
  } catch {
    return [];
  }
}

/** Owner-scoped device inventory; never exposes public keys or signatures. */
export function listDevices(userId: string): DeviceList {
  const rows = db
    .prepare("SELECT * FROM devices WHERE user_id = ? ORDER BY created_at DESC, id ASC")
    .all(userId) as Record<string, unknown>[];
  const devices = rows.map((row) => {
    const id = String(row.id);
    const keyRow = db
      .prepare(
        `SELECT alg, key_epoch, created_at, revoked_at FROM device_keys
         WHERE device_id = ? ORDER BY key_epoch DESC, created_at DESC LIMIT 1`,
      )
      .get(id) as Record<string, unknown> | undefined;
    const grants = db
      .prepare(
        `SELECT id, scope_type, scope_id, created_at, revoked_at FROM device_grants
         WHERE device_id = ? ORDER BY scope_type, scope_id, created_at`,
      )
      .all(id) as Record<string, unknown>[];
    return {
      id,
      keyFingerprint: String(row.key_fingerprint),
      displayLabel: String(row.display_label),
      status: String(row.status) as DeviceStatus,
      createdAt: Number(row.created_at),
      revokedAt: row.revoked_at == null ? null : Number(row.revoked_at),
      key: keyRow
        ? {
            alg: String(keyRow.alg),
            keyEpoch: Number(keyRow.key_epoch),
            createdAt: Number(keyRow.created_at),
            revokedAt: keyRow.revoked_at == null ? null : Number(keyRow.revoked_at),
          }
        : null,
      grants: grants.map((grant) => ({
        id: String(grant.id),
        scopeType: String(grant.scope_type) as PairingScopeEntry["type"],
        scopeId: String(grant.scope_id),
        createdAt: Number(grant.created_at),
        revokedAt: grant.revoked_at == null ? null : Number(grant.revoked_at),
      })),
    };
  });

  const auditRows = db
    .prepare(
      `SELECT * FROM device_audit
       WHERE actor_user_id = ?
       ORDER BY at DESC, id DESC LIMIT ?`,
    )
    .all(userId, DEVICE_AUDIT_LIMIT) as Record<string, unknown>[];
  return {
    devices,
    audit: auditRows.map((row) => ({
      id: String(row.id),
      actorUserId: String(row.actor_user_id),
      deviceId: String(row.device_id),
      requestId: row.request_id == null ? null : String(row.request_id),
      action: String(row.action) as DeviceAuditAction,
      scope: auditScope(row.scope_json),
      result: String(row.result) as DeviceAuditResult,
      at: Number(row.at),
    })),
    auditLimit: DEVICE_AUDIT_LIMIT,
  };
}
