import type { DatabaseSync } from "node:sqlite";

import {
  canonicalPublicBundleJson,
  parseDevicePublicBundle,
} from "../../deviceTranscript.js";
import {
  canonicalJson,
} from "./canonical.js";
import {
  canonicalMobileGrantsJson,
  normalizeGrantConstraints,
  normalizeMobileGrants,
  normalizeMobileResource,
} from "./capabilities.js";
import {
  MobileIdentityRepositoryConflict,
  type MobileIdentityRepository,
} from "./repository.js";
import type {
  MobileAuditRecord,
  MobileAuditSummary,
  MobileDeviceRecord,
  MobileGrant,
  MobilePairingIntentDecisionRecord,
  MobilePairingIntentRecord,
  MobilePairingRequestRecord,
  MobilePairingIntentStatus,
  MobilePairingRequestStatus,
  MobileRoute,
  StoredMobileGrant,
} from "./types.js";
import {
  MobileRouteCompatibilityError,
  normalizeMobileRoutesResult,
  parseGatewayPublicBundle,
} from "./validation.js";

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("invalid mobile identity row");
  }
  return value as Record<string, unknown>;
}

function nullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

function storedGrants(value: unknown, label: string): MobileGrant[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(value));
  } catch {
    throw new Error(`stored ${label} grants are invalid`);
  }
  const grants = normalizeMobileGrants(parsed);
  if (!grants) throw new Error(`stored ${label} grants are invalid`);
  return grants;
}

function storedRoutes(value: unknown): MobileRoute[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(value));
  } catch {
    throw new Error("stored mobile routes are invalid");
  }
  const result = normalizeMobileRoutesResult(parsed);
  if (!result.ok) {
    if (result.code !== "invalid_route") {
      throw new MobileRouteCompatibilityError(result.code);
    }
    throw new Error("stored mobile routes are invalid");
  }
  return result.routes;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeAuditSummary(value: unknown): MobileAuditSummary {
  if (!isRecord(value)) return {};
  const summary: MobileAuditSummary = {};
  if (typeof value.grantCount === "number" && Number.isSafeInteger(value.grantCount)) {
    summary.grantCount = value.grantCount;
  }
  if (typeof value.grantSetDigest === "string" && /^[a-f0-9]{64}$/.test(value.grantSetDigest)) {
    summary.grantSetDigest = value.grantSetDigest;
  }
  if (
    typeof value.keyFingerprintPrefix === "string" &&
    /^[a-f0-9]{8,16}$/.test(value.keyFingerprintPrefix)
  ) {
    summary.keyFingerprintPrefix = value.keyFingerprintPrefix;
  }
  if (
    typeof value.gatewayId === "string" &&
    /^gw:v1:[a-f0-9-]{36}$/.test(value.gatewayId)
  ) {
    summary.gatewayId = value.gatewayId;
  }
  if (typeof value.reason === "string" && /^[a-z0-9_.-]{1,80}$/.test(value.reason)) {
    summary.reason = value.reason;
  }
  return summary;
}

function isUniqueConflict(error: unknown, columns: readonly string[]): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return columns.some((column) => message.includes(column));
}

export class SqliteMobileIdentityRepository implements MobileIdentityRepository {
  private readonly database: DatabaseSync;

  constructor(database: DatabaseSync) {
    this.database = database;
  }

  transaction<T>(operation: () => T): T {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.database.exec("COMMIT");
      return result;
    } catch (cause) {
      try {
        this.database.exec("ROLLBACK");
      } catch {
        /* preserve the original error */
      }
      throw cause;
    }
  }

  expirePairingState(now: number, userId?: string): number {
    let intentChanges = 0;
    let requestChanges = 0;
    if (userId) {
      requestChanges = Number(
        this.database.prepare(
          `UPDATE mobile_pairing_requests
           SET status = 'expired', decided_at = ?
           WHERE user_id = ? AND status = 'pending_owner_confirmation'
             AND intent_id IN (
               SELECT id FROM mobile_pairing_intents
               WHERE user_id = ? AND status IN ('pending', 'redeemed') AND expires_at <= ?
             )`,
        ).run(now, userId, userId, now).changes,
      );
      intentChanges = Number(
        this.database.prepare(
          `UPDATE mobile_pairing_intents
           SET status = 'expired', burned_at = ?
           WHERE user_id = ? AND status IN ('pending', 'redeemed') AND expires_at <= ?`,
        ).run(now, userId, now).changes,
      );
    } else {
      requestChanges = Number(
        this.database.prepare(
          `UPDATE mobile_pairing_requests
           SET status = 'expired', decided_at = ?
           WHERE status = 'pending_owner_confirmation'
             AND intent_id IN (
               SELECT id FROM mobile_pairing_intents
               WHERE status IN ('pending', 'redeemed') AND expires_at <= ?
             )`,
        ).run(now, now).changes,
      );
      intentChanges = Number(
        this.database.prepare(
          `UPDATE mobile_pairing_intents
           SET status = 'expired', burned_at = ?
           WHERE status IN ('pending', 'redeemed') AND expires_at <= ?`,
        ).run(now, now).changes,
      );
    }
    return intentChanges + requestChanges;
  }

  findActiveIntentForUser(userId: string, now: number): MobilePairingIntentRecord | null {
    const row = this.database.prepare(
      `SELECT * FROM mobile_pairing_intents
       WHERE user_id = ? AND status = 'pending' AND expires_at > ?
       ORDER BY issued_at DESC LIMIT 1`,
    ).get(userId, now);
    return row ? this.intentRow(row) : null;
  }

  findIntentById(intentId: string): MobilePairingIntentRecord | null {
    const row = this.database.prepare(
      "SELECT * FROM mobile_pairing_intents WHERE id = ?",
    ).get(intentId);
    return row ? this.intentRow(row) : null;
  }

  findIntentDecisionById(intentId: string): MobilePairingIntentDecisionRecord | null {
    const raw = this.database.prepare(
      `SELECT id, user_id, gateway_id, expires_at, status
       FROM mobile_pairing_intents WHERE id = ?`,
    ).get(intentId);
    if (!raw) return null;
    const row = asRecord(raw);
    return {
      id: String(row.id),
      userId: String(row.user_id),
      gatewayId: String(row.gateway_id),
      expiresAt: Number(row.expires_at),
      status: String(row.status) as MobilePairingIntentDecisionRecord["status"],
    };
  }

  findIntentByCodeHash(codeHash: string): MobilePairingIntentRecord | null {
    const row = this.database.prepare(
      "SELECT * FROM mobile_pairing_intents WHERE code_hash = ?",
    ).get(codeHash);
    return row ? this.intentRow(row) : null;
  }

  insertPairingIntent(record: MobilePairingIntentRecord): void {
    try {
      this.database.prepare(
        `INSERT INTO mobile_pairing_intents (
          id, user_id, code_hash, gateway_id, gateway_display_name,
          gateway_public_bundle_json, gateway_fingerprint, routes_json,
          requested_grants_json, issued_at, expires_at, status, redeemed_at, burned_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        record.id,
        record.userId,
        record.codeHash,
        record.gatewayId,
        record.gatewayDisplayName,
        canonicalJson(record.gatewayPublicBundle),
        record.gatewayFingerprint,
        canonicalJson(record.routes),
        canonicalMobileGrantsJson(record.requestedGrants),
        record.issuedAt,
        record.expiresAt,
        record.status,
        record.redeemedAt,
        record.burnedAt,
      );
    } catch (error) {
      if (isUniqueConflict(error, ["mobile_pairing_intents.code_hash"])) {
        throw new MobileIdentityRepositoryConflict("pairing_intent_active");
      }
      throw error;
    }
  }

  markPairingIntentRedeemed(intentId: string, now: number): boolean {
    return Number(
      this.database.prepare(
        `UPDATE mobile_pairing_intents
         SET status = 'redeemed', redeemed_at = ?
         WHERE id = ? AND status = 'pending' AND expires_at > ?`,
      ).run(now, intentId, now).changes,
    ) === 1;
  }

  markPairingIntentBurned(intentId: string, now: number): boolean {
    return Number(
      this.database.prepare(
        `UPDATE mobile_pairing_intents
         SET status = 'burned', burned_at = ?
         WHERE id = ? AND status IN ('pending', 'redeemed')`,
      ).run(now, intentId).changes,
    ) === 1;
  }

  markPairingIntentExpired(intentId: string, now: number): boolean {
    return Number(
      this.database.prepare(
        `UPDATE mobile_pairing_intents
         SET status = 'expired', burned_at = ?
         WHERE id = ? AND status IN ('pending', 'redeemed') AND expires_at <= ?`,
      ).run(now, intentId, now).changes,
    ) === 1;
  }

  hasPairingNonceSince(nonce: string, since: number): boolean {
    const row = this.database.prepare(
      "SELECT 1 AS found FROM mobile_pairing_requests WHERE nonce = ? AND submitted_at >= ? LIMIT 1",
    ).get(nonce, since);
    return Boolean(row);
  }

  hasPairingTranscriptSince(transcriptHash: string, since: number): boolean {
    const row = this.database.prepare(
      `SELECT 1 AS found FROM mobile_pairing_requests
       WHERE transcript_hash = ? AND submitted_at >= ? LIMIT 1`,
    ).get(transcriptHash, since);
    return Boolean(row);
  }

  insertPairingRequest(record: MobilePairingRequestRecord): void {
    try {
      this.database.prepare(
        `INSERT INTO mobile_pairing_requests (
          id, intent_id, user_id, device_id, device_public_bundle_json,
          device_key_fingerprint, display_label, platform, requested_grants_json,
          transcript_hash, nonce, status, submitted_at, decided_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        record.id,
        record.intentId,
        record.userId,
        record.deviceId,
        canonicalPublicBundleJson(record.devicePublicBundle),
        record.deviceKeyFingerprint,
        record.displayLabel,
        record.platform ?? null,
        canonicalMobileGrantsJson(record.requestedGrants),
        record.transcriptHash,
        record.nonce,
        record.status,
        record.submittedAt,
        record.decidedAt,
      );
    } catch (error) {
      if (
        isUniqueConflict(error, [
          "mobile_pairing_requests.nonce",
          "mobile_pairing_requests.transcript_hash",
        ])
      ) {
        throw new MobileIdentityRepositoryConflict("pairing_replay_detected");
      }
      throw error;
    }
  }

  findPairingRequestById(requestId: string): MobilePairingRequestRecord | null {
    const row = this.database.prepare(
      "SELECT * FROM mobile_pairing_requests WHERE id = ?",
    ).get(requestId);
    return row ? this.pairingRequestRow(row) : null;
  }

  listPendingPairingRequests(
    userId: string,
    now: number,
    limit: number,
  ): MobilePairingRequestRecord[] {
    const rows = this.database.prepare(
      `SELECT request.*
       FROM mobile_pairing_requests AS request
       JOIN mobile_pairing_intents AS intent ON intent.id = request.intent_id
       WHERE request.user_id = ?
         AND request.status = 'pending_owner_confirmation'
         AND intent.status = 'redeemed'
         AND intent.expires_at > ?
       ORDER BY request.submitted_at DESC, request.id DESC
       LIMIT ?`,
    ).all(userId, now, Math.max(1, Math.min(limit, 200)));
    return rows.map((row) => this.pairingRequestRow(row));
  }

  decidePairingRequest(
    requestId: string,
    userId: string,
    expected: "pending_owner_confirmation",
    next: "approved" | "denied" | "expired",
    decidedAt: number,
  ): boolean {
    return Number(
      this.database.prepare(
        `UPDATE mobile_pairing_requests
         SET status = ?, decided_at = ?
         WHERE id = ? AND user_id = ? AND status = ?`,
      ).run(next, decidedAt, requestId, userId, expected).changes,
    ) === 1;
  }

  insertDevice(record: MobileDeviceRecord): void {
    try {
      this.database.prepare(
        `INSERT INTO mobile_devices (
          id, user_id, public_bundle_json, key_fingerprint, display_label,
          status, created_at, revoked_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        record.id,
        record.userId,
        canonicalPublicBundleJson(record.publicBundle),
        record.keyFingerprint,
        record.displayLabel,
        record.status,
        record.createdAt,
        record.revokedAt,
      );
    } catch (error) {
      if (
        isUniqueConflict(error, [
          "mobile_devices.key_fingerprint",
          "mobile_devices.id",
        ])
      ) {
        throw new MobileIdentityRepositoryConflict("device_already_registered");
      }
      throw error;
    }
  }

  upsertApprovedDevice(record: MobileDeviceRecord): void {
    try {
      this.database.prepare(
        `INSERT INTO mobile_devices (
          id, user_id, public_bundle_json, key_fingerprint, display_label,
          status, created_at, revoked_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          user_id = excluded.user_id,
          public_bundle_json = excluded.public_bundle_json,
          key_fingerprint = excluded.key_fingerprint,
          display_label = excluded.display_label,
          status = excluded.status,
          revoked_at = excluded.revoked_at`,
      ).run(
        record.id,
        record.userId,
        canonicalPublicBundleJson(record.publicBundle),
        record.keyFingerprint,
        record.displayLabel,
        record.status,
        record.createdAt,
        record.revokedAt,
      );
    } catch (error) {
      if (
        isUniqueConflict(error, [
          "mobile_devices.key_fingerprint",
          "mobile_devices.id",
        ])
      ) {
        throw new MobileIdentityRepositoryConflict("device_already_registered");
      }
      throw error;
    }
  }

  findActiveDeviceByFingerprint(
    userId: string,
    keyFingerprint: string,
  ): MobileDeviceRecord | null {
    const row = this.database.prepare(
      `SELECT * FROM mobile_devices
       WHERE user_id = ? AND key_fingerprint = ? AND status = 'active'`,
    ).get(userId, keyFingerprint);
    return row ? this.deviceRow(row) : null;
  }

  findDeviceById(deviceId: string): MobileDeviceRecord | null {
    const row = this.database.prepare(
      "SELECT * FROM mobile_devices WHERE id = ?",
    ).get(deviceId);
    return row ? this.deviceRow(row) : null;
  }

  listDevicesForUser(userId: string): MobileDeviceRecord[] {
    return this.database.prepare(
      `SELECT * FROM mobile_devices WHERE user_id = ?
       ORDER BY created_at DESC, id DESC`,
    ).all(userId).map((row) => this.deviceRow(row));
  }

  markDeviceRevoked(deviceId: string, userId: string, revokedAt: number): boolean {
    return Number(
      this.database.prepare(
        `UPDATE mobile_devices SET status = 'revoked', revoked_at = ?
         WHERE id = ? AND user_id = ? AND status = 'active'`,
      ).run(revokedAt, deviceId, userId).changes,
    ) === 1;
  }

  insertGrants(grants: readonly StoredMobileGrant[]): void {
    const statement = this.database.prepare(
      `INSERT INTO mobile_device_grants (
        id, device_id, user_id, capability, resource_kind, resource_id,
        constraints_json, grant_revision, created_at, revoked_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const grant of grants) {
      statement.run(
        grant.id,
        grant.deviceId,
        grant.userId,
        grant.capability,
        grant.resource.kind,
        grant.resource.id,
        canonicalJson(grant.constraints),
        grant.grantRevision,
        grant.createdAt,
        grant.revokedAt,
      );
    }
  }

  listActiveGrants(deviceId: string, userId: string): StoredMobileGrant[] {
    return this.database.prepare(
      `SELECT * FROM mobile_device_grants
       WHERE device_id = ? AND user_id = ? AND revoked_at IS NULL
       ORDER BY capability, resource_kind, resource_id, id`,
    ).all(deviceId, userId).map((row) => this.grantRow(row));
  }

  revokeAllGrants(deviceId: string, userId: string, revokedAt: number): number {
    return Number(
      this.database.prepare(
        `UPDATE mobile_device_grants SET revoked_at = ?
         WHERE device_id = ? AND user_id = ? AND revoked_at IS NULL`,
      ).run(revokedAt, deviceId, userId).changes,
    );
  }

  appendAudit(record: MobileAuditRecord): void {
    this.database.prepare(
      `INSERT INTO mobile_device_audit (
        id, actor_user_id, device_id, request_id, action, summary_json,
        result, at, operation_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      record.id,
      record.actorUserId,
      record.deviceId,
      record.requestId,
      record.action,
      canonicalJson(sanitizeAuditSummary(record.summary)),
      record.result,
      record.at,
      record.operationId,
    );
  }

  listAudit(userId: string, limit: number): MobileAuditRecord[] {
    return this.database.prepare(
      `SELECT * FROM mobile_device_audit WHERE actor_user_id = ?
       ORDER BY at DESC, id DESC LIMIT ?`,
    ).all(userId, Math.max(1, Math.min(limit, 500))).map((raw) => {
      const row = asRecord(raw);
      let summary: unknown = {};
      try {
        summary = JSON.parse(String(row.summary_json));
      } catch {
        summary = {};
      }
      return {
        id: String(row.id),
        actorUserId: String(row.actor_user_id),
        deviceId: row.device_id == null ? null : String(row.device_id),
        requestId: row.request_id == null ? null : String(row.request_id),
        action: String(row.action) as MobileAuditRecord["action"],
        summary: sanitizeAuditSummary(summary),
        result: String(row.result),
        at: Number(row.at),
        operationId: row.operation_id == null ? null : String(row.operation_id),
      };
    });
  }

  private intentRow(raw: unknown): MobilePairingIntentRecord {
    const row = asRecord(raw);
    let parsedBundle: unknown;
    try {
      parsedBundle = JSON.parse(String(row.gateway_public_bundle_json));
    } catch {
      throw new Error("stored mobile gateway public bundle is invalid");
    }
    const bundle = parseGatewayPublicBundle(parsedBundle);
    if (!bundle) throw new Error("stored mobile gateway public bundle is invalid");
    return {
      id: String(row.id),
      userId: String(row.user_id),
      codeHash: String(row.code_hash),
      gatewayId: String(row.gateway_id),
      gatewayDisplayName: String(row.gateway_display_name),
      gatewayPublicBundle: bundle,
      gatewayFingerprint: String(row.gateway_fingerprint),
      routes: storedRoutes(row.routes_json),
      requestedGrants: storedGrants(row.requested_grants_json, "intent"),
      issuedAt: Number(row.issued_at),
      expiresAt: Number(row.expires_at),
      status: String(row.status) as MobilePairingIntentStatus,
      redeemedAt: nullableNumber(row.redeemed_at),
      burnedAt: nullableNumber(row.burned_at),
    };
  }

  private pairingRequestRow(raw: unknown): MobilePairingRequestRecord {
    const row = asRecord(raw);
    let parsedBundle: unknown;
    try {
      parsedBundle = JSON.parse(String(row.device_public_bundle_json));
    } catch {
      throw new Error("stored mobile device public bundle is invalid");
    }
    const bundle = parseDevicePublicBundle(parsedBundle);
    if (!bundle) throw new Error("stored mobile device public bundle is invalid");
    const platform = row.platform == null ? undefined : String(row.platform) as "ios" | "android";
    return {
      id: String(row.id),
      intentId: String(row.intent_id),
      userId: String(row.user_id),
      deviceId: String(row.device_id),
      devicePublicBundle: bundle,
      deviceKeyFingerprint: String(row.device_key_fingerprint),
      displayLabel: String(row.display_label),
      platform,
      requestedGrants: storedGrants(row.requested_grants_json, "request"),
      transcriptHash: String(row.transcript_hash),
      nonce: String(row.nonce),
      status: String(row.status) as MobilePairingRequestStatus,
      submittedAt: Number(row.submitted_at),
      decidedAt: nullableNumber(row.decided_at),
    };
  }

  private deviceRow(raw: unknown): MobileDeviceRecord {
    const row = asRecord(raw);
    let parsedBundle: unknown;
    try {
      parsedBundle = JSON.parse(String(row.public_bundle_json));
    } catch {
      throw new Error("stored mobile device public bundle is invalid");
    }
    const bundle = parseDevicePublicBundle(parsedBundle);
    if (!bundle) throw new Error("stored mobile device public bundle is invalid");
    return {
      id: String(row.id),
      userId: String(row.user_id),
      publicBundle: bundle,
      keyFingerprint: String(row.key_fingerprint),
      displayLabel: String(row.display_label),
      status: String(row.status) as MobileDeviceRecord["status"],
      createdAt: Number(row.created_at),
      revokedAt: nullableNumber(row.revoked_at),
    };
  }

  private grantRow(raw: unknown): StoredMobileGrant {
    const row = asRecord(raw);
    const resource = normalizeMobileResource({
      kind: String(row.resource_kind),
      id: String(row.resource_id),
    });
    if (!resource) throw new Error("stored mobile resource is invalid");
    let parsedConstraints: unknown;
    try {
      parsedConstraints = JSON.parse(String(row.constraints_json));
    } catch {
      throw new Error("stored mobile constraints are invalid");
    }
    const capability = String(row.capability) as StoredMobileGrant["capability"];
    const constraints = normalizeGrantConstraints(capability, parsedConstraints);
    if (!constraints) throw new Error("stored mobile constraints are invalid");
    return {
      id: String(row.id),
      deviceId: String(row.device_id),
      userId: String(row.user_id),
      capability,
      resource,
      constraints,
      grantRevision: Number(row.grant_revision),
      createdAt: Number(row.created_at),
      revokedAt: nullableNumber(row.revoked_at),
    };
  }
}
