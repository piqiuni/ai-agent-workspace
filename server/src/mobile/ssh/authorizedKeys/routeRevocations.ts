import type { DatabaseSync } from "node:sqlite";

import type { MobileRoute } from "../../identity/types.js";
import type { ResolvedAuthorizedKeyBinding, StoredAuthorizedKeyRow } from "./contracts.js";

export class SshAuthorizedKeyRouteRevocationStore {
  readonly #database: DatabaseSync;

  constructor(database: DatabaseSync) {
    this.#database = database;
  }

  hasActive(gatewayId: string, deviceId: string, routeId: string): boolean {
    const row = this.#database.prepare(
      `SELECT 1 AS found FROM mobile_ssh_authorized_key_revocations
       WHERE gateway_id = ? AND device_id = ? AND route_id = ?
         AND reauthorized_at IS NULL LIMIT 1`,
    ).get(gatewayId, deviceId, routeId);
    return Boolean(row);
  }

  record(
    input: {
      readonly gatewayId: string;
      readonly deviceId: string;
      readonly userId: string;
      readonly routeId: string;
      readonly routeHandle: string;
      readonly reason: string;
      readonly actorUserId: string;
      readonly operationId: string | null;
    },
    now: number,
  ): void {
    this.#database.prepare(
      `INSERT INTO mobile_ssh_authorized_key_revocations (
         gateway_id, device_id, user_id, route_id, route_handle, reason,
         revoked_by, revoked_at, operation_id,
         reauthorized_at, reauthorized_by, reauthorization_operation_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)
       ON CONFLICT(gateway_id, device_id, route_id) DO UPDATE SET
         user_id = excluded.user_id,
         route_handle = excluded.route_handle,
         reason = excluded.reason,
         revoked_by = excluded.revoked_by,
         revoked_at = excluded.revoked_at,
         operation_id = excluded.operation_id,
         reauthorized_at = NULL,
         reauthorized_by = NULL,
         reauthorization_operation_id = NULL`,
    ).run(
      input.gatewayId,
      input.deviceId,
      input.userId,
      input.routeId,
      input.routeHandle,
      input.reason,
      input.actorUserId,
      now,
      input.operationId,
    );
  }

  recordRows(
    rows: readonly StoredAuthorizedKeyRow[],
    reason: string,
    actorUserId: string,
    operationId: string | undefined,
    now: number,
  ): void {
    for (const row of rows) {
      this.record(
        {
          gatewayId: row.gateway_id,
          deviceId: row.device_id,
          userId: row.user_id,
          routeId: row.route_id,
          routeHandle: row.route_handle,
          reason,
          actorUserId,
          operationId: operationId ?? null,
        },
        now,
      );
    }
  }

  clearInTransaction(
    binding: ResolvedAuthorizedKeyBinding,
    actorUserId: string,
    operationId: string,
    now: number,
  ): void {
    this.#database.prepare(
      `UPDATE mobile_ssh_authorized_key_revocations
       SET reauthorized_at = ?, reauthorized_by = ?, reauthorization_operation_id = ?
       WHERE gateway_id = ? AND device_id = ? AND route_id = ? AND reauthorized_at IS NULL`,
    ).run(
      now,
      actorUserId,
      operationId,
      binding.gatewayId,
      binding.deviceId,
      binding.routeId,
    );
  }

  parseRoute(routeJson: string): Extract<MobileRoute, { readonly kind: "ssh" }> | null {
    try {
      const route = JSON.parse(routeJson) as MobileRoute;
      return route.kind === "ssh" ? route : null;
    } catch {
      return null;
    }
  }
}
