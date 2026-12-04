import { db } from "./core.js";

export interface AgentRow {
  id: string;
  userId: string;
  name: string;
  createdAt: number;
  lastSeenAt: number | null;
  revoked: boolean;
}

function rowToAgent(row: Record<string, unknown>): AgentRow {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    name: String(row.name),
    createdAt: Number(row.created_at),
    lastSeenAt: row.last_seen_at == null ? null : Number(row.last_seen_at),
    revoked: Number(row.revoked) === 1,
  };
}

export function insertAgent(
  userId: string,
  id: string,
  name: string,
  tokenHash: string,
): AgentRow {
  const now = Date.now();
  db.prepare(
    "INSERT INTO agents (id, user_id, name, token_hash, created_at, revoked) VALUES (?, ?, ?, ?, ?, 0)",
  ).run(id, userId, name, tokenHash, now);
  return { id, userId, name, createdAt: now, lastSeenAt: null, revoked: false };
}

export function listAgents(userId: string): AgentRow[] {
  const rows = db
    .prepare("SELECT * FROM agents WHERE user_id = ? ORDER BY created_at ASC")
    .all(userId) as Record<string, unknown>[];
  return rows.map(rowToAgent);
}

export function getAgent(id: string): AgentRow | null {
  const row = db.prepare("SELECT * FROM agents WHERE id = ?").get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToAgent(row) : null;
}

export function agentForTokenHash(tokenHash: string): AgentRow | null {
  const row = db
    .prepare("SELECT * FROM agents WHERE token_hash = ? AND revoked = 0")
    .get(tokenHash) as Record<string, unknown> | undefined;
  return row ? rowToAgent(row) : null;
}

export function touchAgent(id: string): void {
  db.prepare("UPDATE agents SET last_seen_at = ? WHERE id = ?").run(Date.now(), id);
}

export function revokeAgent(id: string): void {
  db.prepare("DELETE FROM agents WHERE id = ?").run(id);
}

export function agentsForUserCount(userId: string): number {
  const row = db
    .prepare("SELECT COUNT(*) AS n FROM agents WHERE user_id = ? AND revoked = 0")
    .get(userId) as Record<string, unknown> | undefined;
  return Number(row?.n ?? 0);
}
