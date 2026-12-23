import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import { canonicalJson } from "../../identity/canonical.js";
import type { MobileIdentityRepository } from "../../identity/repository.js";
import type { MobileRoute } from "../../identity/types.js";
import { normalizeMobileRoutesResult } from "../../identity/validation.js";
import { sshRouteMatchesPolicy } from "../policy.js";
import type { SshDirectPolicy } from "../types.js";
import {
  SSH_AUTHORIZED_KEY_COMMENT_PREFIX,
  SshAuthorizedKeyProvisionerError,
  type ResolvedAuthorizedKeyBinding,
  type SshAuthorizedKeyBindingView,
  type StoredAuthorizedKeyRow,
} from "./contracts.js";
import {
  readAuthorizedKeysFile,
  renderAuthorizedKeyBindingLine,
  sshAuthorizedKeyRouteId,
  sshPublicKeyFingerprint,
  writeAuthorizedKeysFile,
} from "./helpers.js";

export interface SshAuthorizedKeyLedgerOptions {
  readonly database: DatabaseSync;
  readonly repository: MobileIdentityRepository;
  readonly gatewayId: string;
  readonly gatewayHttpPort: number;
  readonly mobileProtocolPort: number;
  readonly policy: SshDirectPolicy;
  readonly filePath: string;
  readonly now: () => number;
  readonly randomUUID: () => string;
}

export class SshAuthorizedKeyLedger {
  readonly #database: DatabaseSync;
  readonly #repository: MobileIdentityRepository;
  readonly #gatewayId: string;
  readonly #gatewayHttpPort: number;
  readonly #mobileProtocolPort: number;
  readonly #policy: SshDirectPolicy;
  readonly #filePath: string;
  readonly #now: () => number;
  readonly #randomUUID: () => string;

  constructor(options: SshAuthorizedKeyLedgerOptions) {
    this.#database = options.database;
    this.#repository = options.repository;
    this.#gatewayId = options.gatewayId;
    this.#gatewayHttpPort = options.gatewayHttpPort;
    this.#mobileProtocolPort = options.mobileProtocolPort;
    this.#policy = options.policy;
    this.#filePath = options.filePath;
    this.#now = options.now;
    this.#randomUUID = options.randomUUID;
  }

  reconcile(): void {
    this.reconcileAt(this.#now());
  }

  upsert(
    binding: ResolvedAuthorizedKeyBinding,
    intentId: string,
    operationId: string,
  ): SshAuthorizedKeyBindingView {
    const now = this.#now();
    this.reconcileAt(now);
    const existing = this.#database.prepare(
      `SELECT status FROM mobile_ssh_authorized_keys
       WHERE gateway_id = ? AND device_id = ? AND route_id = ? AND key_handle = ?`,
    ).get(
      binding.gatewayId,
      binding.deviceId,
      binding.routeId,
      binding.keyHandle,
    ) as { readonly status?: string } | undefined;
    if (existing?.status === "removed" || existing?.status === "removal_pending") {
      throw new SshAuthorizedKeyProvisionerError(
        "ssh_key_revoked",
        "a revoked SSH key handle cannot be reinstalled",
      );
    }
    const routeJson = canonicalJson(binding.route);
    this.transaction(() => {
      const previous = this.#database.prepare(
        `SELECT * FROM mobile_ssh_authorized_keys
         WHERE gateway_id = ? AND device_id = ? AND route_id = ?
           AND key_handle <> ? AND status IN ('upsert_pending', 'active')`,
      ).all(
        binding.gatewayId,
        binding.deviceId,
        binding.routeId,
        binding.keyHandle,
      ) as unknown as StoredAuthorizedKeyRow[];
      for (const row of previous) {
        this.#database.prepare(
          `UPDATE mobile_ssh_authorized_keys
           SET status = 'removal_pending', removal_reason = 'superseded', updated_at = ?
           WHERE gateway_id = ? AND device_id = ? AND route_id = ? AND key_handle = ?`,
        ).run(now, row.gateway_id, row.device_id, row.route_id, row.key_handle);
        this.auditRow(row, "remove", "pending", {
          reason: "superseded",
          operationId,
          at: now,
        });
      }
      this.#database.prepare(
        `INSERT INTO mobile_ssh_authorized_keys (
           gateway_id, device_id, user_id, intent_id, bootstrap_digest,
           route_id, route_handle, key_handle, key_fingerprint, public_key,
           route_json, status, removal_reason, created_at, updated_at, removed_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'upsert_pending', NULL, ?, ?, NULL)
         ON CONFLICT(gateway_id, device_id, route_id, key_handle) DO UPDATE SET
           user_id = excluded.user_id,
           intent_id = excluded.intent_id,
           bootstrap_digest = excluded.bootstrap_digest,
           route_handle = excluded.route_handle,
           key_fingerprint = excluded.key_fingerprint,
           public_key = excluded.public_key,
           route_json = excluded.route_json,
           status = 'upsert_pending',
           removal_reason = NULL,
           updated_at = excluded.updated_at,
           removed_at = NULL`,
      ).run(
        binding.gatewayId,
        binding.deviceId,
        binding.userId,
        intentId,
        binding.bootstrapDigest,
        binding.routeId,
        binding.routeHandle,
        binding.keyHandle,
        binding.keyFingerprint,
        binding.publicKey,
        routeJson,
        now,
        now,
      );
    });
    this.syncFile();
    this.transaction(() => {
      this.#database.prepare(
        `UPDATE mobile_ssh_authorized_keys
         SET status = 'active', removal_reason = NULL, updated_at = ?
         WHERE gateway_id = ? AND device_id = ? AND route_id = ? AND key_handle = ?
           AND status = 'upsert_pending'`,
      ).run(now, binding.gatewayId, binding.deviceId, binding.routeId, binding.keyHandle);
      this.#database.prepare(
        `UPDATE mobile_ssh_authorized_keys
         SET status = 'removed', updated_at = ?, removed_at = ?
         WHERE gateway_id = ? AND status = 'removal_pending'`,
      ).run(now, now, binding.gatewayId);
    });
    this.auditBinding(binding, "upsert", "active", null, operationId, now);
    return this.view(this.requireRow(binding));
  }

  removeExact(
    binding: ResolvedAuthorizedKeyBinding,
    reason: string,
    operationId?: string,
  ): { readonly removed: number } {
    return this.queueRemoval(
      [[binding.gatewayId, binding.deviceId, binding.routeId, binding.keyHandle]],
      reason,
      binding.userId,
      operationId,
    );
  }

  removeRouteForOwner(input: {
    readonly actorUserId: string;
    readonly routeHandle: string;
    readonly operationId?: string;
  }): { readonly removed: number } {
    const rows = this.#database.prepare(
      `SELECT * FROM mobile_ssh_authorized_keys
       WHERE gateway_id = ? AND route_handle = ? AND user_id = ?
         AND status IN ('upsert_pending', 'active')`,
    ).all(this.#gatewayId, input.routeHandle, input.actorUserId) as unknown as StoredAuthorizedKeyRow[];
    if (rows.length === 0) {
      throw new SshAuthorizedKeyProvisionerError("not_found", "authorized key route was not found");
    }
    return this.queueRemoval(
      rows.map((row) => [row.gateway_id, row.device_id, row.route_id, row.key_handle] as const),
      "route_deleted",
      input.actorUserId,
      input.operationId,
    );
  }

  removeIntent(intentId: string, userId: string, reason = "pairing_closed"): number {
    const rows = this.#database.prepare(
      `SELECT * FROM mobile_ssh_authorized_keys
       WHERE gateway_id = ? AND intent_id = ? AND user_id = ?
         AND status IN ('upsert_pending', 'active')`,
    ).all(this.#gatewayId, intentId, userId) as unknown as StoredAuthorizedKeyRow[];
    if (rows.length === 0) return 0;
    return this.queueRemoval(
      rows.map((row) => [row.gateway_id, row.device_id, row.route_id, row.key_handle] as const),
      reason,
      userId,
    ).removed;
  }

  removeDevice(deviceId: string, userId?: string, reason = "device_revoked"): number {
    const rows = (userId
      ? this.#database.prepare(
          `SELECT * FROM mobile_ssh_authorized_keys
           WHERE gateway_id = ? AND device_id = ? AND user_id = ?
             AND status IN ('upsert_pending', 'active')`,
        ).all(this.#gatewayId, deviceId, userId)
      : this.#database.prepare(
          `SELECT * FROM mobile_ssh_authorized_keys
           WHERE gateway_id = ? AND device_id = ?
             AND status IN ('upsert_pending', 'active')`,
        ).all(this.#gatewayId, deviceId)) as unknown as StoredAuthorizedKeyRow[];
    if (rows.length === 0) return 0;
    return this.queueRemoval(
      rows.map((row) => [row.gateway_id, row.device_id, row.route_id, row.key_handle] as const),
      reason,
      rows[0]!.user_id,
    ).removed;
  }

  removeDeviceRoute(deviceId: string, route: MobileRoute, reason = "authorization_revoked"): number {
    const routeId = sshAuthorizedKeyRouteId(route, this.#policy);
    const rows = this.#database.prepare(
      `SELECT * FROM mobile_ssh_authorized_keys
       WHERE gateway_id = ? AND device_id = ? AND route_id = ?
         AND status IN ('upsert_pending', 'active')`,
    ).all(this.#gatewayId, deviceId, routeId) as unknown as StoredAuthorizedKeyRow[];
    if (rows.length === 0) return 0;
    return this.queueRemoval(
      rows.map((row) => [row.gateway_id, row.device_id, row.route_id, row.key_handle] as const),
      reason,
      rows[0]!.user_id,
    ).removed;
  }

  assertApprovalReady(requestId: string, userId: string): boolean {
    const request = this.#repository.findPairingRequestById(requestId);
    if (!request || request.userId !== userId) return false;
    const intent = this.#repository.findIntentById(request.intentId);
    if (!intent || intent.userId !== userId || intent.gatewayId !== this.#gatewayId) return false;
    const routes = normalizeMobileRoutesResult(intent.routes, this.#gatewayHttpPort);
    if (!routes.ok) return false;
    const sshRoutes = routes.routes.filter(
      (route): route is Extract<MobileRoute, { readonly kind: "ssh" }> => route.kind === "ssh",
    );
    if (sshRoutes.length === 0) return true;
    const file = readAuthorizedKeysFile(this.#filePath);
    for (const route of sshRoutes) {
      if (!sshRouteMatchesPolicy(route, this.#policy)) return false;
      const routeId = sshAuthorizedKeyRouteId(route, this.#policy);
      const row = this.#database.prepare(
        `SELECT * FROM mobile_ssh_authorized_keys
         WHERE gateway_id = ? AND device_id = ? AND user_id = ? AND intent_id = ?
           AND route_id = ? AND status = 'active' LIMIT 1`,
      ).get(this.#gatewayId, request.deviceId, userId, intent.id, routeId) as unknown as
        | StoredAuthorizedKeyRow
        | undefined;
      if (!row || !file.includes(`${this.lineForRow(row)}\n`)) return false;
    }
    return true;
  }

  listForOwner(userId: string): SshAuthorizedKeyBindingView[] {
    const rows = this.#database.prepare(
      `SELECT * FROM mobile_ssh_authorized_keys
       WHERE gateway_id = ? AND user_id = ?
         AND status IN ('active', 'removal_pending')
       ORDER BY updated_at DESC, key_fingerprint`,
    ).all(this.#gatewayId, userId) as unknown as StoredAuthorizedKeyRow[];
    return rows.map((row) => this.view(row));
  }

  isFingerprintActive(deviceId: string, keyFingerprint: string): boolean {
    const row = this.#database.prepare(
      `SELECT 1 AS found FROM mobile_ssh_authorized_keys
       WHERE gateway_id = ? AND device_id = ? AND key_fingerprint = ?
         AND status = 'active' LIMIT 1`,
    ).get(this.#gatewayId, deviceId, keyFingerprint);
    return Boolean(row) && readAuthorizedKeysFile(this.#filePath).includes(` key=${keyFingerprint} `);
  }

  private queueRemoval(
    keys: readonly (readonly [string, string, string, string])[],
    reason: string,
    actorUserId: string,
    operationId?: string,
  ): { readonly removed: number } {
    const now = this.#now();
    let matched = 0;
    this.transaction(() => {
      for (const [gatewayId, deviceId, routeId, keyHandle] of keys) {
        const row = this.#database.prepare(
          `SELECT * FROM mobile_ssh_authorized_keys
           WHERE gateway_id = ? AND device_id = ? AND route_id = ? AND key_handle = ?
             AND status IN ('upsert_pending', 'active', 'removal_pending')`,
        ).get(gatewayId, deviceId, routeId, keyHandle) as unknown as StoredAuthorizedKeyRow | undefined;
        if (!row) continue;
        matched += 1;
        if (row.status !== "removal_pending") {
          this.#database.prepare(
            `UPDATE mobile_ssh_authorized_keys
             SET status = 'removal_pending', removal_reason = ?, updated_at = ?
             WHERE gateway_id = ? AND device_id = ? AND route_id = ? AND key_handle = ?`,
          ).run(reason, now, gatewayId, deviceId, routeId, keyHandle);
        }
        this.auditRow(row, "remove", "pending", { reason, operationId, at: now }, actorUserId);
      }
    });
    if (matched === 0) return { removed: 0 };
    this.syncFile();
    this.finalizeRemoved(actorUserId, reason, operationId);
    return { removed: matched };
  }

  private finalizeRemoved(actorUserId: string, reason: string, operationId?: string): void {
    const now = this.#now();
    const rows = this.#database.prepare(
      `SELECT * FROM mobile_ssh_authorized_keys
       WHERE gateway_id = ? AND status = 'removal_pending'`,
    ).all(this.#gatewayId) as unknown as StoredAuthorizedKeyRow[];
    this.transaction(() => {
      this.#database.prepare(
        `UPDATE mobile_ssh_authorized_keys
         SET status = 'removed', updated_at = ?, removed_at = ?
         WHERE gateway_id = ? AND status = 'removal_pending'`,
      ).run(now, now, this.#gatewayId);
    });
    for (const row of rows) {
      this.auditRow(row, "remove", "removed", {
        reason: row.removal_reason ?? reason,
        operationId,
        at: now,
      }, actorUserId);
    }
  }

  private reconcileAt(now: number): void {
    const rows = this.#database.prepare(
      `SELECT * FROM mobile_ssh_authorized_keys
       WHERE gateway_id = ? AND status IN ('upsert_pending', 'active')`,
    ).all(this.#gatewayId) as unknown as StoredAuthorizedKeyRow[];
    const stale: StoredAuthorizedKeyRow[] = [];
    for (const row of rows) {
      const reason = this.staleReason(row, now);
      if (!reason) continue;
      stale.push(row);
      this.transaction(() => {
        this.#database.prepare(
          `UPDATE mobile_ssh_authorized_keys
           SET status = 'removal_pending', removal_reason = ?, updated_at = ?
           WHERE gateway_id = ? AND device_id = ? AND route_id = ? AND key_handle = ?`,
        ).run(reason, now, row.gateway_id, row.device_id, row.route_id, row.key_handle);
        this.auditRow(row, "reconcile", "pending", { reason, at: now });
      });
    }
    this.syncFile();
    const pending = this.#database.prepare(
      `SELECT COUNT(*) AS count FROM mobile_ssh_authorized_keys
       WHERE gateway_id = ? AND status = 'removal_pending'`,
    ).get(this.#gatewayId) as { readonly count?: number } | undefined;
    if (Number(pending?.count ?? 0) > 0) {
      this.finalizeRemoved(stale[0]?.user_id ?? rows[0]?.user_id ?? "system", "reconciled");
    }
  }

  private staleReason(row: StoredAuthorizedKeyRow, now: number): string | null {
    const intent = this.#repository.findIntentById(row.intent_id);
    if (
      !intent ||
      intent.userId !== row.user_id ||
      intent.gatewayId !== this.#gatewayId ||
      !["pending", "redeemed", "burned"].includes(intent.status)
    ) {
      return "pairing_closed";
    }
    if (intent.status !== "burned" && intent.expiresAt <= now) return "pairing_expired";
    const device = this.#repository.findDeviceById(row.device_id);
    if (device) {
      if (device.userId !== row.user_id || device.status !== "active") return "device_revoked";
      if (this.#repository.listActiveGrants(device.id, device.userId).length === 0) {
        return "authorization_revoked";
      }
    } else {
      const request = this.#database.prepare(
        `SELECT status FROM mobile_pairing_requests
         WHERE intent_id = ? AND device_id = ? ORDER BY submitted_at DESC LIMIT 1`,
      ).get(row.intent_id, row.device_id) as { readonly status?: string } | undefined;
      if (request?.status === "denied" || request?.status === "expired") return "pairing_closed";
      if (intent.status === "burned" && request?.status !== "approved") return "pairing_closed";
    }
    let route: MobileRoute;
    try {
      route = JSON.parse(row.route_json) as MobileRoute;
    } catch {
      return "invalid_binding";
    }
    if (!sshRouteMatchesPolicy(route, this.#policy)) return "policy_revoked";
    const routes = normalizeMobileRoutesResult(intent.routes, this.#gatewayHttpPort);
    if (
      !routes.ok ||
      !routes.routes.some((candidate) =>
        candidate.kind === "ssh" && canonicalJson(candidate) === canonicalJson(route),
      )
    ) {
      return "route_deleted";
    }
    if (
      row.key_fingerprint !== sshPublicKeyFingerprint(row.public_key) ||
      row.route_id !== sshAuthorizedKeyRouteId(route, this.#policy)
    ) {
      return "binding_invalid";
    }
    return null;
  }

  private syncFile(): void {
    const existing = readAuthorizedKeysFile(this.#filePath);
    const unmanaged = existing
      .split(/\r?\n/u)
      .filter((line) => line.length > 0 && !line.includes(` ${SSH_AUTHORIZED_KEY_COMMENT_PREFIX} `));
    const rows = this.#database.prepare(
      `SELECT * FROM mobile_ssh_authorized_keys
       WHERE gateway_id = ? AND status IN ('upsert_pending', 'active')
       ORDER BY route_id, key_fingerprint`,
    ).all(this.#gatewayId) as unknown as StoredAuthorizedKeyRow[];
    const managed = rows.map((row) => this.lineForRow(row)).sort();
    const next = [...unmanaged, ...managed];
    const content = next.length === 0 ? "" : `${next.join("\n")}\n`;
    if (content === existing) return;
    writeAuthorizedKeysFile(this.#filePath, content, this.#randomUUID);
  }

  private lineForRow(row: StoredAuthorizedKeyRow): string {
    try {
      return renderAuthorizedKeyBindingLine({
        gatewayId: row.gateway_id,
        deviceId: row.device_id,
        bootstrapDigest: row.bootstrap_digest,
        routeId: row.route_id,
        routeHandle: row.route_handle,
        keyHandle: row.key_handle,
        keyFingerprint: row.key_fingerprint,
        publicKey: row.public_key,
      }, this.#gatewayHttpPort, this.#mobileProtocolPort);
    } catch {
      throw new SshAuthorizedKeyProvisionerError(
        "ssh_key_provisioning_failed",
        "stored authorized key cannot be rendered safely",
      );
    }
  }

  private requireRow(binding: ResolvedAuthorizedKeyBinding): StoredAuthorizedKeyRow {
    return this.#database.prepare(
      `SELECT * FROM mobile_ssh_authorized_keys
       WHERE gateway_id = ? AND device_id = ? AND route_id = ? AND key_handle = ?`,
    ).get(
      binding.gatewayId,
      binding.deviceId,
      binding.routeId,
      binding.keyHandle,
    ) as unknown as StoredAuthorizedKeyRow;
  }

  private auditBinding(
    binding: ResolvedAuthorizedKeyBinding,
    action: "upsert" | "remove" | "reconcile",
    result: string,
    reason: string | null,
    operationId: string | null,
    at: number,
  ): void {
    this.#database.prepare(
      `INSERT INTO mobile_ssh_authorized_key_audit (
         user_id, gateway_id, device_id, route_id, key_fingerprint,
         action, result, reason, operation_id, at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      binding.userId,
      binding.gatewayId,
      binding.deviceId,
      binding.routeId,
      binding.keyFingerprint,
      action,
      result,
      reason,
      operationId,
      at,
    );
  }

  private auditRow(
    row: StoredAuthorizedKeyRow,
    action: "upsert" | "remove" | "reconcile",
    result: string,
    options: { readonly reason?: string | null; readonly operationId?: string; readonly at: number },
    actorUserId = row.user_id,
  ): void {
    this.#database.prepare(
      `INSERT INTO mobile_ssh_authorized_key_audit (
         user_id, gateway_id, device_id, route_id, key_fingerprint,
         action, result, reason, operation_id, at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      actorUserId,
      row.gateway_id,
      row.device_id,
      row.route_id,
      row.key_fingerprint,
      action,
      result,
      options.reason ?? null,
      options.operationId ?? null,
      options.at,
    );
  }

  private view(row: StoredAuthorizedKeyRow): SshAuthorizedKeyBindingView {
    return Object.freeze({
      gatewayId: row.gateway_id,
      deviceId: row.device_id,
      routeId: row.route_id,
      routeHandle: row.route_handle,
      keyHandle: row.key_handle,
      keyFingerprint: row.key_fingerprint,
      status: row.status === "active" ? "active" as const : "removal_pending" as const,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    });
  }

  private transaction(operation: () => void): void {
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      operation();
      this.#database.exec("COMMIT");
    } catch (error) {
      try {
        this.#database.exec("ROLLBACK");
      } catch {
        // Preserve the primary failure.
      }
      if (error instanceof SshAuthorizedKeyProvisionerError) throw error;
      throw new SshAuthorizedKeyProvisionerError(
        "keystore_unavailable",
        "SSH authorized key state could not be persisted",
      );
    }
  }
}
