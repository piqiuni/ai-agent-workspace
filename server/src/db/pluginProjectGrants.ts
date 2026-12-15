import type { DatabaseSync } from "node:sqlite";
import type { PluginProjectGrant } from "../plugins/types.js";

export interface StoredPluginProjectGrant extends PluginProjectGrant {
  manifestDigest: string;
}

export function ensurePluginProjectGrantsSchema(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS plugin_project_grants (
      grant_id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      plugin_id TEXT NOT NULL,
      namespace TEXT NOT NULL,
      permissions_json TEXT NOT NULL,
      manifest_digest TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('active', 'revoked')),
      granted_at INTEGER NOT NULL,
      revoked_at INTEGER,
      revision INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS plugin_project_grant_active
      ON plugin_project_grants(user_id, project_id, plugin_id, namespace)
      WHERE status = 'active';
    CREATE TABLE IF NOT EXISTS plugin_project_operations (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      operation_id TEXT NOT NULL,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      request_digest TEXT NOT NULL,
      response_json TEXT NOT NULL,
      PRIMARY KEY(user_id, operation_id)
    );
  `);
}

export function listPluginProjectGrants(
  database: DatabaseSync, userId: string, projectId: string,
): StoredPluginProjectGrant[] {
  const rows = database.prepare(
    `SELECT * FROM plugin_project_grants WHERE user_id = ? AND project_id = ?
     ORDER BY granted_at, grant_id`,
  ).all(userId, projectId) as Record<string, unknown>[];
  return rows.map((row) => ({
    grantId: String(row.grant_id), projectId: String(row.project_id),
    pluginId: String(row.plugin_id), namespace: String(row.namespace),
    permissions: JSON.parse(String(row.permissions_json)),
    manifestDigest: String(row.manifest_digest),
    status: row.status as PluginProjectGrant["status"],
    grantedAt: Number(row.granted_at),
    revokedAt: row.revoked_at === null ? null : Number(row.revoked_at),
    revision: Number(row.revision),
  }));
}

export function insertPluginProjectGrant(
  database: DatabaseSync, userId: string, grant: StoredPluginProjectGrant,
): void {
  database.prepare(
    `INSERT INTO plugin_project_grants
     (grant_id,user_id,project_id,plugin_id,namespace,permissions_json,manifest_digest,
      status,granted_at,revoked_at,revision) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(grant.grantId, userId, grant.projectId, grant.pluginId, grant.namespace,
    JSON.stringify(grant.permissions), grant.manifestDigest, grant.status,
    grant.grantedAt, grant.revokedAt, grant.revision);
}
