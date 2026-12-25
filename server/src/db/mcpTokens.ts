import type { DatabaseSync } from "node:sqlite";
import { db } from "./core.js";

export interface McpTokenRow {
  id: string;
  userId: string;
  name: string;
  tokenPrefix: string;
  tokenHash: string;
  scopesJson: string;
  createdAt: number;
  lastUsedAt: number | null;
  expiresAt: number | null;
  revokedAt: number | null;
}

export function ensureMcpTokensSchema(database: DatabaseSync): void {
  database.exec(`
CREATE TABLE IF NOT EXISTS mcp_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  token_prefix TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  scopes_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  expires_at INTEGER,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_mcp_tokens_user_created
  ON mcp_tokens(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mcp_tokens_hash
  ON mcp_tokens(token_hash);
`);
}

function rowToMcpToken(row: Record<string, unknown>): McpTokenRow {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    name: String(row.name),
    tokenPrefix: String(row.token_prefix),
    tokenHash: String(row.token_hash),
    scopesJson: String(row.scopes_json),
    createdAt: Number(row.created_at),
    lastUsedAt: row.last_used_at == null ? null : Number(row.last_used_at),
    expiresAt: row.expires_at == null ? null : Number(row.expires_at),
    revokedAt: row.revoked_at == null ? null : Number(row.revoked_at),
  };
}

export interface InsertMcpTokenInput {
  id: string;
  userId: string;
  name: string;
  tokenPrefix: string;
  tokenHash: string;
  scopesJson: string;
  createdAt: number;
  expiresAt: number | null;
}

export function insertMcpToken(input: InsertMcpTokenInput): McpTokenRow {
  db.prepare(
    `INSERT INTO mcp_tokens
      (id, user_id, name, token_prefix, token_hash, scopes_json, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.userId,
    input.name,
    input.tokenPrefix,
    input.tokenHash,
    input.scopesJson,
    input.createdAt,
    input.expiresAt,
  );
  return {
    id: input.id,
    userId: input.userId,
    name: input.name,
    tokenPrefix: input.tokenPrefix,
    tokenHash: input.tokenHash,
    scopesJson: input.scopesJson,
    createdAt: input.createdAt,
    lastUsedAt: null,
    expiresAt: input.expiresAt,
    revokedAt: null,
  };
}

export function listMcpTokensForUser(userId: string): McpTokenRow[] {
  const rows = db
    .prepare(
      "SELECT * FROM mcp_tokens WHERE user_id = ? ORDER BY created_at DESC, id ASC",
    )
    .all(userId) as Record<string, unknown>[];
  return rows.map(rowToMcpToken);
}

export function getMcpTokenForUser(userId: string, id: string): McpTokenRow | null {
  const row = db
    .prepare("SELECT * FROM mcp_tokens WHERE user_id = ? AND id = ?")
    .get(userId, id) as Record<string, unknown> | undefined;
  return row ? rowToMcpToken(row) : null;
}

export function findMcpTokenByHash(tokenHash: string): McpTokenRow | null {
  const row = db
    .prepare("SELECT * FROM mcp_tokens WHERE token_hash = ?")
    .get(tokenHash) as Record<string, unknown> | undefined;
  return row ? rowToMcpToken(row) : null;
}

export function countActiveMcpTokensForUser(userId: string, now: number): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n
       FROM mcp_tokens
       WHERE user_id = ?
         AND revoked_at IS NULL
         AND (expires_at IS NULL OR expires_at > ?)`,
    )
    .get(userId, now) as Record<string, unknown> | undefined;
  return Number(row?.n ?? 0);
}

export function updateMcpTokenForUser(
  userId: string,
  id: string,
  patch: { name?: string; scopesJson?: string },
): McpTokenRow | null {
  const existing = getMcpTokenForUser(userId, id);
  if (!existing || existing.revokedAt !== null) return null;
  const nextName = patch.name ?? existing.name;
  const nextScopesJson = patch.scopesJson ?? existing.scopesJson;
  db.prepare(
    `UPDATE mcp_tokens
     SET name = ?, scopes_json = ?
     WHERE user_id = ? AND id = ? AND revoked_at IS NULL`,
  ).run(nextName, nextScopesJson, userId, id);
  return { ...existing, name: nextName, scopesJson: nextScopesJson };
}

export function revokeMcpTokenForUser(
  userId: string,
  id: string,
  revokedAt: number,
): McpTokenRow | null {
  const existing = getMcpTokenForUser(userId, id);
  if (!existing) return null;
  if (existing.revokedAt !== null) return existing;
  db.prepare(
    `UPDATE mcp_tokens
     SET revoked_at = ?
     WHERE user_id = ? AND id = ? AND revoked_at IS NULL`,
  ).run(revokedAt, userId, id);
  return { ...existing, revokedAt };
}

export function deleteMcpTokenForUser(userId: string, id: string): boolean {
  const result = db
    .prepare("DELETE FROM mcp_tokens WHERE user_id = ? AND id = ?")
    .run(userId, id);
  return Number(result.changes) > 0;
}

export function touchMcpTokenLastUsed(id: string, usedAt: number): void {
  db.prepare("UPDATE mcp_tokens SET last_used_at = ? WHERE id = ?").run(usedAt, id);
}
