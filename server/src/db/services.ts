import { db } from "./core.js";

export interface ServiceRow {
  id: string;
  userId: string;
  hostId: string;
  port: number;
  label: string;
  hostLabel: string;
  token: string;
  createdAt: number;
  lastUsedAt: number | null;
}

function rowToService(row: Record<string, unknown>): ServiceRow {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    hostId: String(row.host_id),
    port: Number(row.port),
    label: String(row.label),
    hostLabel: String(row.host_label),
    token: String(row.token),
    createdAt: Number(row.created_at),
    lastUsedAt: row.last_used_at == null ? null : Number(row.last_used_at),
  };
}

export function listServiceRows(userId: string, hostId?: string): ServiceRow[] {
  const rows = (
    hostId
      ? db
          .prepare("SELECT * FROM services WHERE user_id = ? AND host_id = ? ORDER BY created_at DESC")
          .all(userId, hostId)
      : db
          .prepare("SELECT * FROM services WHERE user_id = ? ORDER BY created_at DESC")
          .all(userId)
  ) as Record<string, unknown>[];
  return rows.map(rowToService);
}

export function findServiceByHostPort(
  userId: string,
  hostId: string,
  port: number,
): ServiceRow | null {
  const row = db
    .prepare("SELECT * FROM services WHERE user_id = ? AND host_id = ? AND port = ?")
    .get(userId, hostId, port) as Record<string, unknown> | undefined;
  return row ? rowToService(row) : null;
}

export function findServiceByHostLabel(hostLabel: string): ServiceRow | null {
  const row = db
    .prepare("SELECT * FROM services WHERE host_label = ?")
    .get(hostLabel) as Record<string, unknown> | undefined;
  return row ? rowToService(row) : null;
}

export function findServiceRow(userId: string, id: string): ServiceRow | null {
  const row = db
    .prepare("SELECT * FROM services WHERE user_id = ? AND id = ?")
    .get(userId, id) as Record<string, unknown> | undefined;
  return row ? rowToService(row) : null;
}

export function insertServiceRow(input: {
  id: string;
  userId: string;
  hostId: string;
  port: number;
  label: string;
  hostLabel: string;
  token: string;
}): ServiceRow {
  const createdAt = Date.now();
  db.prepare(
    "INSERT INTO services (id, user_id, host_id, port, label, host_label, token, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)",
  ).run(
    input.id,
    input.userId,
    input.hostId,
    input.port,
    input.label,
    input.hostLabel,
    input.token,
    createdAt,
  );
  return {
    ...input,
    createdAt,
    lastUsedAt: null,
  };
}

export function deleteServiceRow(userId: string, id: string): boolean {
  const row = findServiceRow(userId, id);
  if (!row) return false;
  db.prepare("DELETE FROM services WHERE user_id = ? AND id = ?").run(userId, id);
  return true;
}

export function touchServiceRow(id: string): void {
  db.prepare("UPDATE services SET last_used_at = ? WHERE id = ?").run(Date.now(), id);
}
