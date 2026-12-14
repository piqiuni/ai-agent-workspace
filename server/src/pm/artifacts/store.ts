import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { McpSkillsError } from "../../mcpSkills/fsFence.js";
import { artifactReference } from "./ledger.js";
import type { ArtifactVersion } from "./types.js";

export function ensureArtifactIndex(database: DatabaseSync): void {
  database.exec(`CREATE TABLE IF NOT EXISTS pm_artifact_versions (
    version_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, project_id TEXT NOT NULL,
    artifact_id TEXT NOT NULL, operation_id TEXT NOT NULL, request_digest TEXT NOT NULL,
    created_at INTEGER NOT NULL, snapshot_json TEXT NOT NULL,
    UNIQUE(user_id, project_id, operation_id)
  );
  CREATE INDEX IF NOT EXISTS pm_artifact_versions_project
    ON pm_artifact_versions(user_id, project_id, created_at);`);
}

export function getArtifactVersion(
  database: DatabaseSync, userId: string, projectId: string, versionId: string,
): ArtifactVersion | null {
  const row = database.prepare(`SELECT snapshot_json FROM pm_artifact_versions
    WHERE user_id = ? AND project_id = ? AND version_id = ?`).get(userId, projectId, versionId) as
      { snapshot_json: string } | undefined;
  return row ? JSON.parse(row.snapshot_json) as ArtifactVersion : null;
}

export function listArtifactVersions(
  database: DatabaseSync, userId: string, projectId: string,
  filter: { kind?: string; since?: number; artifactId?: string; limit?: number } = {},
): ArtifactVersion[] {
  const limit = Math.min(1000, Math.max(1, filter.limit ?? 200));
  const rows = database.prepare(`SELECT snapshot_json FROM pm_artifact_versions
    WHERE user_id = ? AND project_id = ? AND created_at >= ?
    ${filter.artifactId ? "AND artifact_id = ?" : ""}
    ${filter.kind ? "AND json_extract(snapshot_json, '$.kind') = ?" : ""}
    ORDER BY created_at DESC, rowid DESC LIMIT ?`)
    .all(userId, projectId, filter.since ?? 0, ...(filter.artifactId ? [filter.artifactId] : []),
      ...(filter.kind ? [filter.kind] : []), limit) as
      Array<{ snapshot_json: string }>;
  return rows.map(row => JSON.parse(row.snapshot_json) as ArtifactVersion);
}

export function artifactOperation(
  database: DatabaseSync, userId: string, projectId: string, operationId: string, request: unknown,
): ArtifactVersion | null {
  const row = database.prepare(`SELECT snapshot_json, request_digest FROM pm_artifact_versions
    WHERE user_id = ? AND project_id = ? AND operation_id = ?`).get(userId, projectId, operationId) as
      { snapshot_json: string; request_digest: string } | undefined;
  if (!row) return null;
  if (row.request_digest !== requestDigest(request)) {
    throw new McpSkillsError("Operation request changed", 409, "idempotency_conflict");
  }
  return JSON.parse(row.snapshot_json) as ArtifactVersion;
}

function requestDigest(request: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(request)).digest("hex");
}

export function insertArtifactVersion(
  database: DatabaseSync, userId: string, projectId: string, operationId: string,
  request: unknown, snapshot: Omit<ArtifactVersion, "artifactId" | "versionId" | "canonicalRef" | "versionRef" | "projectId">,
  existingArtifactId?: string,
): ArtifactVersion {
  const ownTransaction = !database.isTransaction;
  if (ownTransaction) database.exec("BEGIN IMMEDIATE");
  try {
    const prior = artifactOperation(database, userId, projectId, operationId, request);
    if (prior) {
      if (ownTransaction) database.exec("COMMIT");
      return prior;
    }
    if (existingArtifactId && !database.prepare(`SELECT 1 FROM pm_artifact_versions
      WHERE user_id = ? AND project_id = ? AND artifact_id = ?`)
      .get(userId, projectId, existingArtifactId)) {
      throw new McpSkillsError("Artifact not found", 404, "not_found");
    }
    const artifactId = existingArtifactId ?? `artifact_${crypto.randomUUID()}`;
    const versionId = `artifact-version_${crypto.randomUUID()}`;
    const version: ArtifactVersion = { ...snapshot, projectId, artifactId, versionId,
      canonicalRef: artifactReference(projectId, artifactId),
      versionRef: artifactReference(projectId, artifactId, versionId) };
    database.prepare(`INSERT INTO pm_artifact_versions
      (version_id, user_id, project_id, artifact_id, operation_id, request_digest, created_at, snapshot_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(versionId, userId, projectId, artifactId, operationId,
        requestDigest(request), version.createdAt, JSON.stringify(version));
    if (ownTransaction) database.exec("COMMIT");
    return version;
  } catch (error) {
    if (ownTransaction && database.isTransaction) database.exec("ROLLBACK");
    throw error;
  }
}
