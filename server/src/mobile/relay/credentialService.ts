import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import { canonicalJson } from "../identity/canonical.js";
import type { MobileRoute } from "../identity/types.js";
import { credentialAad, gatewayAad, pendingAad } from "./aad.js";
import { decryptRelaySecret, encryptRelaySecret } from "./crypto.js";
import { listActiveRelayRouteIds } from "./credentialRouteQueries.js";
import {
  RELAY_CREDENTIAL_TTL_MS,
  RELAY_RECOVERY_ROTATE_MARGIN_MS,
  RELAY_RECOVERY_TTL_MS,
  deriveGatewayRelayCredential,
  deriveRelayEpochCredential,
  deriveRelaySeed,
  hashRelayCredential,
  sameCredentialHash,
} from "./derivation.js";
export const RELAY_CREDENTIAL_REFRESH_DOMAIN =
  "ai-agent-workspace/mobile-relay-credential-refresh/v1\0";

export interface RelayCredentialDescriptor {
  readonly routeId: string;
  readonly epoch: number;
  readonly expiresAt: number;
  readonly recoveryEpoch: number;
  readonly recoveryExpiresAt: number;
}

export interface RelayCredentialRefreshDescriptor {
  readonly v: 1;
  readonly type: "mobile-relay-credential-refresh";
  readonly gatewayId: string;
  readonly deviceId: string;
  readonly routeId: string;
  readonly epoch: number;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly recoveryEpoch: number;
  readonly recoveryIssuedAt: number;
  readonly recoveryExpiresAt: number;
  readonly operationId: string;
}

export interface RelayCredentialIntentInput {
  readonly intentId: string;
  readonly userId: string;
  readonly gatewayId: string;
  readonly routes: readonly MobileRoute[];
  readonly pairingCode: string;
  readonly expiresAt: number;
  readonly bootstrapDigest: string;
  readonly now: number;
}

export interface RelayCredentialDeviceInput {
  readonly intentId: string;
  readonly userId: string;
  readonly deviceId: string;
  readonly gatewayId: string;
  readonly routes: readonly MobileRoute[];
  readonly now: number;
}

export interface RelayCredentialSigner {
  sign(transcript: Uint8Array): Promise<string> | string;
}

export interface MobileRelayCredentialServiceOptions {
  readonly database: DatabaseSync;
  readonly masterSecret: Buffer;
  readonly gatewayId: string;
  readonly signer: RelayCredentialSigner;
  readonly now?: () => number;
  readonly randomBytes?: (size: number) => Buffer;
  readonly credentialTtlMs?: number;
  readonly recoveryTtlMs?: number;
  readonly recoveryRotateMarginMs?: number;
}

export type RelayJoinAuthRole = "gateway" | "mobile";

export interface RelayJoinAuthorizationRequest {
  readonly connectionId: string;
  readonly role: RelayJoinAuthRole;
  readonly routeId: string;
  readonly credential: Buffer;
  readonly remoteAddress: string | null;
}

export type RelayJoinAuthorization = { readonly allowed: true } | { readonly allowed: false };

export type MobileRelayCredentialErrorCode =
  | "invalid_request"
  | "authorization_denied"
  | "not_found"
  | "conflict"
  | "credential_unavailable";

export class MobileRelayCredentialError extends Error {
  readonly code: MobileRelayCredentialErrorCode;

  constructor(code: MobileRelayCredentialErrorCode, message: string) {
    super(message);
    this.name = "MobileRelayCredentialError";
    this.code = code;
  }
}

interface PendingRow {
  readonly intent_id: string;
  readonly user_id: string;
  readonly gateway_id: string;
  readonly route_id: string;
  readonly seed_envelope: string;
  readonly bootstrap_digest: string;
  readonly expires_at: number;
  readonly revoked_at: number | null;
}

interface CredentialRow {
  readonly device_id: string;
  readonly user_id: string;
  readonly gateway_id: string;
  readonly route_id: string;
  readonly seed_envelope: string;
  readonly bootstrap_digest: string;
  readonly short_epoch: number;
  readonly short_issued_at: number;
  readonly short_expires_at: number;
  readonly previous_short_epoch: number | null;
  readonly previous_short_expires_at: number | null;
  readonly recovery_epoch: number;
  readonly recovery_issued_at: number;
  readonly recovery_expires_at: number;
  readonly previous_recovery_epoch: number | null;
  readonly previous_recovery_expires_at: number | null;
  readonly revoked_at: number | null;
  readonly updated_at: number;
}

interface RouteRow {
  readonly route_id: string;
  readonly gateway_id: string;
  readonly origin: string;
  readonly gateway_seed_envelope: string;
  readonly gateway_expires_at: number;
  readonly revoked_at: number | null;
}

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ROUTE_ID = /^[A-Za-z0-9_-]{16,128}$/;

function positiveSafeInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
  return value;
}

function routeDescriptorList(routes: readonly MobileRoute[]) {
  return routes.filter(
    (route): route is Extract<MobileRoute, { kind: "relay" }> => route.kind === "relay",
  );
}

export class MobileRelayCredentialService {
  readonly #database: DatabaseSync;
  readonly #masterSecret: Buffer;
  readonly #gatewayId: string;
  readonly #signer: RelayCredentialSigner;
  readonly #now: () => number;
  readonly #randomBytes: (size: number) => Buffer;
  readonly #credentialTtlMs: number;
  readonly #recoveryTtlMs: number;
  readonly #recoveryRotateMarginMs: number;

  constructor(options: MobileRelayCredentialServiceOptions) {
    this.#database = options.database;
    this.#masterSecret = options.masterSecret;
    this.#gatewayId = options.gatewayId;
    this.#signer = options.signer;
    this.#now = options.now ?? Date.now;
    this.#randomBytes = options.randomBytes ?? ((size) => crypto.randomBytes(size));
    this.#credentialTtlMs = positiveSafeInteger(
      options.credentialTtlMs ?? RELAY_CREDENTIAL_TTL_MS,
      "credentialTtlMs",
    );
    this.#recoveryTtlMs = positiveSafeInteger(
      options.recoveryTtlMs ?? RELAY_RECOVERY_TTL_MS,
      "recoveryTtlMs",
    );
    this.#recoveryRotateMarginMs = positiveSafeInteger(
      options.recoveryRotateMarginMs ?? RELAY_RECOVERY_ROTATE_MARGIN_MS,
      "recoveryRotateMarginMs",
    );
  }

  provisionIntent(input: RelayCredentialIntentInput): void {
    if (input.gatewayId !== this.#gatewayId) {
      throw new MobileRelayCredentialError("invalid_request", "gateway id does not match");
    }
    const now = input.now;
    for (const route of routeDescriptorList(input.routes)) {
      const seed = deriveRelaySeed(input.pairingCode, input.gatewayId, route.routeId);
      try {
        this.#ensureRoute(route, input.gatewayId, now);
        const envelope = encryptRelaySecret(
          seed,
          this.#masterSecret,
          pendingAad(input.intentId, input.gatewayId, route.routeId),
        );
        this.#database.prepare(
          `INSERT INTO mobile_relay_pending_credentials
             (intent_id, user_id, gateway_id, route_id, seed_envelope,
              bootstrap_digest, expires_at, revoked_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
        ).run(
          input.intentId,
          input.userId,
          input.gatewayId,
          route.routeId,
          envelope,
          input.bootstrapDigest,
          input.expiresAt,
        );
      } finally {
        seed.fill(0);
      }
    }
  }

  activateDevice(input: RelayCredentialDeviceInput): void {
    if (input.gatewayId !== this.#gatewayId) {
      throw new MobileRelayCredentialError("invalid_request", "gateway id does not match");
    }
    const now = input.now;
    for (const route of routeDescriptorList(input.routes)) {
      const pending = this.#database.prepare(
        `SELECT * FROM mobile_relay_pending_credentials
         WHERE intent_id = ? AND route_id = ? AND revoked_at IS NULL`,
      ).get(input.intentId, route.routeId) as PendingRow | undefined;
      if (!pending) {
        throw new MobileRelayCredentialError(
          "credential_unavailable",
          "pending Relay credential was not provisioned",
        );
      }
      const seed = decryptRelaySecret(
        pending.seed_envelope,
        this.#masterSecret,
        pendingAad(input.intentId, input.gatewayId, route.routeId),
      );
      try {
        const envelope = encryptRelaySecret(
          seed,
          this.#masterSecret,
          credentialAad(input.deviceId, input.gatewayId, route.routeId),
        );
        this.#database.prepare(
          `INSERT INTO mobile_relay_credentials
             (device_id, user_id, gateway_id, route_id, seed_envelope, bootstrap_digest,
              short_epoch, short_issued_at, short_expires_at,
              previous_short_epoch, previous_short_expires_at,
              recovery_epoch, recovery_issued_at, recovery_expires_at,
              previous_recovery_epoch, previous_recovery_expires_at,
              revoked_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, 0, ?, 1, ?, ?, NULL, NULL, NULL, ?)
           ON CONFLICT(device_id, route_id) DO UPDATE SET
             user_id = excluded.user_id,
             gateway_id = excluded.gateway_id,
             seed_envelope = excluded.seed_envelope,
             bootstrap_digest = excluded.bootstrap_digest,
             short_epoch = excluded.short_epoch,
             short_issued_at = excluded.short_issued_at,
             short_expires_at = excluded.short_expires_at,
             previous_short_epoch = 0,
             previous_short_expires_at = NULL,
             recovery_epoch = excluded.recovery_epoch,
             recovery_issued_at = excluded.recovery_issued_at,
             recovery_expires_at = excluded.recovery_expires_at,
             previous_recovery_epoch = NULL,
             previous_recovery_expires_at = NULL,
             revoked_at = NULL,
             updated_at = excluded.updated_at`,
        ).run(
          input.deviceId,
          input.userId,
          input.gatewayId,
          route.routeId,
          envelope,
          pending.bootstrap_digest,
          now,
          now + this.#credentialTtlMs,
          pending.expires_at,
          now,
          now + this.#recoveryTtlMs,
          now,
        );
      } finally {
        seed.fill(0);
      }
    }
    this.#database.prepare(
      `DELETE FROM mobile_relay_pending_credentials WHERE intent_id = ?`,
    ).run(input.intentId);
  }

  revokeIntent(intentId: string): void {
    this.#database.prepare(
      `UPDATE mobile_relay_pending_credentials
       SET revoked_at = ? WHERE intent_id = ? AND revoked_at IS NULL`,
    ).run(this.#now(), intentId);
  }

  revokeDevice(deviceId: string, userId: string): void {
    this.#database.prepare(
      `UPDATE mobile_relay_credentials
       SET revoked_at = ?, updated_at = ?
       WHERE device_id = ? AND user_id = ? AND revoked_at IS NULL`,
    ).run(this.#now(), this.#now(), deviceId, userId);
  }

  describeDevice(deviceId: string, gatewayId: string): RelayCredentialDescriptor[] {
    if (gatewayId !== this.#gatewayId) return [];
    const rows = this.#database.prepare(
      `SELECT * FROM mobile_relay_credentials
       WHERE device_id = ? AND gateway_id = ? AND revoked_at IS NULL
       ORDER BY route_id`,
    ).all(deviceId, gatewayId) as unknown as CredentialRow[];
    return rows.map((row) => ({
      routeId: row.route_id,
      epoch: row.short_epoch,
      expiresAt: row.short_expires_at,
      recoveryEpoch: row.recovery_epoch,
      recoveryExpiresAt: row.recovery_expires_at,
    }));
  }

  async issueRefresh(input: {
    readonly userId: string;
    readonly deviceId: string;
    readonly routeId: string;
    readonly knownEpoch: number;
    readonly operationId: string;
  }): Promise<{
    readonly descriptor: RelayCredentialRefreshDescriptor;
    readonly signature: string;
  }> {
    if (
      !ROUTE_ID.test(input.routeId) ||
      !UUID.test(input.operationId) ||
      !Number.isSafeInteger(input.knownEpoch) ||
      input.knownEpoch < 0
    ) {
      throw new MobileRelayCredentialError("invalid_request", "refresh request is invalid");
    }
    const existing = this.#refreshOperation(input.operationId);
    if (existing) {
      if (
        existing.user_id !== input.userId ||
        existing.device_id !== input.deviceId ||
        existing.route_id !== input.routeId
      ) {
        throw new MobileRelayCredentialError("conflict", "refresh operation identity changed");
      }
      return {
        descriptor: JSON.parse(existing.descriptor_json) as RelayCredentialRefreshDescriptor,
        signature: existing.signature,
      };
    }
    const row = this.#credentialRow(input.deviceId, input.routeId);
    if (!row || row.user_id !== input.userId || row.revoked_at !== null) {
      throw new MobileRelayCredentialError("not_found", "mobile Relay credential was not found");
    }
    this.#assertDeviceActive(input.userId, input.deviceId);
    if (input.knownEpoch > row.short_epoch) {
      throw new MobileRelayCredentialError("conflict", "refresh epoch is ahead of the Gateway");
    }
    const now = this.#now();
    let shortEpoch = row.short_epoch;
    let shortIssuedAt = row.short_issued_at;
    let shortExpiresAt = row.short_expires_at;
    let previousShortEpoch = row.previous_short_epoch;
    let previousShortExpiresAt = row.previous_short_expires_at;
    if (row.short_expires_at <= now || input.knownEpoch === row.short_epoch) {
      previousShortEpoch = row.short_epoch;
      previousShortExpiresAt = row.short_expires_at;
      shortEpoch = row.short_epoch + 1;
      shortIssuedAt = now;
      shortExpiresAt = now + this.#credentialTtlMs;
    }
    let recoveryEpoch = row.recovery_epoch;
    let recoveryIssuedAt = row.recovery_issued_at;
    let recoveryExpiresAt = row.recovery_expires_at;
    let previousRecoveryEpoch = row.previous_recovery_epoch;
    let previousRecoveryExpiresAt = row.previous_recovery_expires_at;
    if (
      row.recovery_expires_at <= now ||
      row.recovery_expires_at - now <= this.#recoveryRotateMarginMs
    ) {
      previousRecoveryEpoch = row.recovery_epoch;
      previousRecoveryExpiresAt = row.recovery_expires_at;
      recoveryEpoch = row.recovery_epoch + 1;
      recoveryIssuedAt = now;
      recoveryExpiresAt = now + this.#recoveryTtlMs;
    }
    this.#database.prepare(
      `UPDATE mobile_relay_credentials
       SET short_epoch = ?, short_issued_at = ?, short_expires_at = ?,
           previous_short_epoch = ?, previous_short_expires_at = ?,
           recovery_epoch = ?, recovery_issued_at = ?, recovery_expires_at = ?,
           previous_recovery_epoch = ?, previous_recovery_expires_at = ?,
           updated_at = ?
       WHERE device_id = ? AND route_id = ?`,
    ).run(
      shortEpoch,
      shortIssuedAt,
      shortExpiresAt,
      previousShortEpoch,
      previousShortExpiresAt,
      recoveryEpoch,
      recoveryIssuedAt,
      recoveryExpiresAt,
      previousRecoveryEpoch,
      previousRecoveryExpiresAt,
      now,
      input.deviceId,
      input.routeId,
    );
    this.#database.prepare(
      `UPDATE mobile_relay_routes
       SET gateway_expires_at = MAX(gateway_expires_at, ?), updated_at = ?
       WHERE route_id = ? AND revoked_at IS NULL`,
    ).run(now + this.#recoveryTtlMs, now, input.routeId);
    const descriptor: RelayCredentialRefreshDescriptor = {
      v: 1,
      type: "mobile-relay-credential-refresh",
      gatewayId: row.gateway_id,
      deviceId: input.deviceId,
      routeId: input.routeId,
      epoch: shortEpoch,
      issuedAt: shortIssuedAt,
      expiresAt: shortExpiresAt,
      recoveryEpoch,
      recoveryIssuedAt,
      recoveryExpiresAt,
      operationId: input.operationId,
    };
    const signature = await this.#signer.sign(refreshSigningPayload(descriptor));
    this.#database.prepare(
      `INSERT INTO mobile_relay_refresh_operations
         (operation_id, user_id, device_id, route_id, descriptor_json, signature, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.operationId,
      input.userId,
      input.deviceId,
      input.routeId,
      canonicalJson(descriptor),
      signature,
      now,
    );
    return { descriptor, signature };
  }

  routeBindingContext(routeId: string, deviceId: string): {
    readonly gatewayId: string;
    readonly origin: string;
    readonly pending: {
      readonly userId: string;
      readonly bootstrapDigest: string;
      readonly expiresAt: number;
    } | null;
    readonly approved: {
      readonly userId: string;
      readonly bootstrapDigest: string;
    } | null;
  } | null {
    if (!ROUTE_ID.test(routeId) || deviceId.length === 0) return null;
    const now = this.#now();
    const route = this.#database.prepare(
      `SELECT * FROM mobile_relay_routes
       WHERE route_id = ? AND revoked_at IS NULL AND gateway_expires_at > ?`,
    ).get(routeId, now) as RouteRow | undefined;
    if (!route) return null;
    const pending = this.#database.prepare(
      `SELECT * FROM mobile_relay_pending_credentials
       WHERE route_id = ? AND revoked_at IS NULL AND expires_at > ? LIMIT 1`,
    ).get(routeId, now) as PendingRow | undefined;
    const approved = this.#credentialRow(deviceId, routeId);
    return {
      gatewayId: route.gateway_id,
      origin: route.origin,
      pending: pending
        ? {
            userId: pending.user_id,
            bootstrapDigest: pending.bootstrap_digest,
            expiresAt: pending.expires_at,
          }
        : null,
      approved:
        approved && approved.revoked_at === null
          ? {
              userId: approved.user_id,
              bootstrapDigest: approved.bootstrap_digest,
            }
          : null,
    };
  }

  getRefreshOperation(input: {
    readonly userId: string;
    readonly deviceId: string;
    readonly routeId: string;
    readonly operationId: string;
  }): {
    readonly descriptor: RelayCredentialRefreshDescriptor;
    readonly signature: string;
  } {
    if (!ROUTE_ID.test(input.routeId) || !UUID.test(input.operationId)) {
      throw new MobileRelayCredentialError("invalid_request", "refresh lookup is invalid");
    }
    const row = this.#refreshOperation(input.operationId);
    if (
      !row ||
      row.user_id !== input.userId ||
      row.device_id !== input.deviceId ||
      row.route_id !== input.routeId
    ) {
      throw new MobileRelayCredentialError("not_found", "refresh operation was not found");
    }
    this.#assertDeviceActive(input.userId, input.deviceId);
    return {
      descriptor: JSON.parse(row.descriptor_json) as RelayCredentialRefreshDescriptor,
      signature: row.signature,
    };
  }

  authorizeJoin(request: RelayJoinAuthorizationRequest): RelayJoinAuthorization {
    if (!ROUTE_ID.test(request.routeId) || request.credential.byteLength !== 32) {
      return { allowed: false };
    }
    return this.authorizeJoinDigest({
      connectionId: request.connectionId,
      role: request.role,
      routeId: request.routeId,
      credentialSha256: hashRelayCredential(request.credential),
      remoteAddress: request.remoteAddress,
    });
  }

  authorizeJoinDigest(request: {
    readonly connectionId: string;
    readonly role: RelayJoinAuthRole;
    readonly routeId: string;
    readonly credentialSha256: Buffer;
    readonly remoteAddress: string | null;
  }): RelayJoinAuthorization {
    if (!ROUTE_ID.test(request.routeId) || request.credentialSha256.byteLength !== 32) {
      return { allowed: false };
    }
    const now = this.#now();
    const route = this.#database.prepare(
      `SELECT * FROM mobile_relay_routes
       WHERE route_id = ? AND revoked_at IS NULL AND gateway_expires_at > ?`,
    ).get(request.routeId, now) as RouteRow | undefined;
    if (!route) return { allowed: false };
    const supplied = request.credentialSha256;
    let allowed = false;
    if (request.role === "gateway") {
      const seed = decryptRelaySecret(
        route.gateway_seed_envelope,
        this.#masterSecret,
        gatewayAad(route.gateway_id, route.route_id),
      );
      try {
        const candidate = deriveGatewayRelayCredential(seed, route.gateway_id, route.route_id);
        if (sameCredentialHash(hashRelayCredential(candidate), supplied)) allowed = true;
        candidate.fill(0);
      } finally {
        seed.fill(0);
      }
      return { allowed };
    }
    const pendingRows = this.#database.prepare(
      `SELECT * FROM mobile_relay_pending_credentials
       WHERE route_id = ? AND revoked_at IS NULL AND expires_at > ?`,
    ).all(request.routeId, now) as unknown as PendingRow[];
    for (const pending of pendingRows) {
      const seed = decryptRelaySecret(
        pending.seed_envelope,
        this.#masterSecret,
        pendingAad(pending.intent_id, pending.gateway_id, pending.route_id),
      );
      try {
        if (sameCredentialHash(hashRelayCredential(seed), supplied)) allowed = true;
      } finally {
        seed.fill(0);
      }
    }
    const approvedRows = this.#database.prepare(
      `SELECT credential.* FROM mobile_relay_credentials AS credential
       JOIN mobile_devices AS device
         ON device.id = credential.device_id AND device.user_id = credential.user_id
       WHERE credential.route_id = ? AND credential.revoked_at IS NULL
         AND device.status = 'active'
         AND EXISTS (
           SELECT 1 FROM mobile_device_grants AS grant_row
           WHERE grant_row.device_id = credential.device_id
             AND grant_row.user_id = credential.user_id
             AND grant_row.revoked_at IS NULL
         )`,
    ).all(request.routeId) as unknown as CredentialRow[];
    for (const row of approvedRows) {
      const seed = decryptRelaySecret(
        row.seed_envelope,
        this.#masterSecret,
        credentialAad(row.device_id, row.gateway_id, row.route_id),
      );
      try {
        const candidates: Array<{ epoch: number; kind: "mobile" | "recovery"; expiresAt: number }> = [];
        if (row.short_expires_at > now) {
          candidates.push({ epoch: row.short_epoch, kind: "mobile", expiresAt: row.short_expires_at });
        }
        if (
          row.previous_short_epoch !== null &&
          row.previous_short_expires_at !== null &&
          row.previous_short_expires_at > now
        ) {
          candidates.push({
            epoch: row.previous_short_epoch,
            kind: "mobile",
            expiresAt: row.previous_short_expires_at,
          });
        }
        if (row.recovery_expires_at > now) {
          candidates.push({
            epoch: row.recovery_epoch,
            kind: "recovery",
            expiresAt: row.recovery_expires_at,
          });
        }
        if (
          row.previous_recovery_epoch !== null &&
          row.previous_recovery_expires_at !== null &&
          row.previous_recovery_expires_at > now
        ) {
          candidates.push({
            epoch: row.previous_recovery_epoch,
            kind: "recovery",
            expiresAt: row.previous_recovery_expires_at,
          });
        }
        for (const candidate of candidates) {
          if (candidate.expiresAt <= now) continue;
          const credential = deriveRelayEpochCredential(
            seed,
            row.gateway_id,
            row.route_id,
            candidate.epoch,
            candidate.kind,
          );
          if (sameCredentialHash(hashRelayCredential(credential), supplied)) allowed = true;
          credential.fill(0);
        }
      } finally {
        seed.fill(0);
      }
    }
    return { allowed };
  }

  activeRouteIds(): string[] {
    return listActiveRelayRouteIds(this.#database, this.#now());
  }

  gatewayCredentialForRoute(routeId: string): {
    readonly origin: string;
    readonly credential: Buffer;
    readonly expiresAt: number;
  } {
    const now = this.#now();
    const route = this.#database.prepare(
      `SELECT * FROM mobile_relay_routes
       WHERE route_id = ? AND revoked_at IS NULL AND gateway_expires_at > ?`,
    ).get(routeId, now) as RouteRow | undefined;
    if (!route) {
      throw new MobileRelayCredentialError("not_found", "Relay route was not found");
    }
    const seed = decryptRelaySecret(
      route.gateway_seed_envelope,
      this.#masterSecret,
      gatewayAad(route.gateway_id, route.route_id),
    );
    try {
      return {
        origin: route.origin,
        credential: deriveGatewayRelayCredential(seed, route.gateway_id, route.route_id),
        expiresAt: route.gateway_expires_at,
      };
    } finally {
      seed.fill(0);
    }
  }

  #ensureRoute(
    route: Extract<MobileRoute, { kind: "relay" }>,
    gatewayId: string,
    now: number,
  ): void {
    const existing = this.#database.prepare(
      `SELECT * FROM mobile_relay_routes WHERE route_id = ?`,
    ).get(route.routeId) as RouteRow | undefined;
    if (existing) {
      if (
        existing.gateway_id !== gatewayId ||
        existing.origin !== route.origin ||
        existing.revoked_at !== null
      ) {
        throw new MobileRelayCredentialError("conflict", "Relay route binding changed");
      }
      this.#database.prepare(
        `UPDATE mobile_relay_routes
         SET gateway_expires_at = MAX(gateway_expires_at, ?), updated_at = ?
         WHERE route_id = ?`,
      ).run(now + this.#recoveryTtlMs, now, route.routeId);
      return;
    }
    const gatewaySeed = this.#randomBytes(32);
    try {
      this.#database.prepare(
        `INSERT INTO mobile_relay_routes
           (route_id, gateway_id, origin, gateway_seed_envelope,
            gateway_expires_at, revoked_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`,
      ).run(
        route.routeId,
        gatewayId,
        route.origin,
        encryptRelaySecret(gatewaySeed, this.#masterSecret, gatewayAad(gatewayId, route.routeId)),
        now + this.#recoveryTtlMs,
        now,
        now,
      );
    } finally {
      gatewaySeed.fill(0);
    }
  }

  #credentialRow(deviceId: string, routeId: string): CredentialRow | undefined {
    return this.#database.prepare(
      `SELECT * FROM mobile_relay_credentials WHERE device_id = ? AND route_id = ?`,
    ).get(deviceId, routeId) as CredentialRow | undefined;
  }

  #refreshOperation(operationId: string):
    | {
        readonly user_id: string;
        readonly device_id: string;
        readonly route_id: string;
        readonly descriptor_json: string;
        readonly signature: string;
      }
    | undefined {
    return this.#database.prepare(
      `SELECT * FROM mobile_relay_refresh_operations WHERE operation_id = ?`,
    ).get(operationId) as {
      readonly user_id: string;
      readonly device_id: string;
      readonly route_id: string;
      readonly descriptor_json: string;
      readonly signature: string;
    } | undefined;
  }

  #assertDeviceActive(userId: string, deviceId: string): void {
    const device = this.#database.prepare(
      `SELECT status FROM mobile_devices WHERE id = ? AND user_id = ?`,
    ).get(deviceId, userId) as { readonly status?: string } | undefined;
    const grant = this.#database.prepare(
      `SELECT 1 AS ok FROM mobile_device_grants
       WHERE device_id = ? AND user_id = ? AND revoked_at IS NULL LIMIT 1`,
    ).get(deviceId, userId);
    if (device?.status !== "active" || !grant) {
      throw new MobileRelayCredentialError("authorization_denied", "mobile device is not active");
    }
  }
}

export function refreshSigningPayload(
  descriptor: RelayCredentialRefreshDescriptor,
): Buffer {
  return Buffer.concat([
    Buffer.from(RELAY_CREDENTIAL_REFRESH_DOMAIN, "utf8"),
    Buffer.from(canonicalJson(JSON.parse(JSON.stringify(descriptor))), "utf8"),
  ]);
}
