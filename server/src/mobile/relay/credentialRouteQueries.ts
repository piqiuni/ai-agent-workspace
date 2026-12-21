import type { DatabaseSync } from "node:sqlite";

export function listActiveRelayRouteIds(database: DatabaseSync, now: number): string[] {
  const rows = database.prepare(
    `SELECT route.route_id FROM mobile_relay_routes AS route
     WHERE route.revoked_at IS NULL AND route.gateway_expires_at > ?
       AND (
         EXISTS (
           SELECT 1 FROM mobile_relay_pending_credentials AS pending
           WHERE pending.route_id = route.route_id
             AND pending.revoked_at IS NULL AND pending.expires_at > ?
         )
         OR EXISTS (
           SELECT 1 FROM mobile_relay_credentials AS credential
           JOIN mobile_devices AS device
             ON device.id = credential.device_id AND device.user_id = credential.user_id
           WHERE credential.route_id = route.route_id
             AND credential.revoked_at IS NULL AND device.status = 'active'
             AND EXISTS (
               SELECT 1 FROM mobile_device_grants AS grant_row
               WHERE grant_row.device_id = credential.device_id
                 AND grant_row.user_id = credential.user_id
                 AND grant_row.revoked_at IS NULL
             )
         )
       )
     ORDER BY route.route_id`,
  ).all(now, now) as Array<{ readonly route_id: string }>;
  return rows.map((row) => row.route_id);
}
