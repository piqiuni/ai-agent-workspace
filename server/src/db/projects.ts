import { db } from "./core.js";

export interface ProjectRow {
  id: string;
  userId: string;
  name: string;
  createdAt: number;
  updatedAt: number;
}

function rowToProject(row: Record<string, unknown>): ProjectRow {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    name: String(row.name),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function listProjects(userId: string): ProjectRow[] {
  return (
    db
      .prepare("SELECT * FROM projects WHERE user_id = ? ORDER BY updated_at DESC, name ASC")
      .all(userId) as Record<string, unknown>[]
  ).map(rowToProject);
}

export function getProject(userId: string, id: string): ProjectRow | null {
  const row = db
    .prepare("SELECT * FROM projects WHERE user_id = ? AND id = ?")
    .get(userId, id) as Record<string, unknown> | undefined;
  return row ? rowToProject(row) : null;
}

export function insertProject(userId: string, id: string, name: string): ProjectRow {
  const now = Date.now();
  db.prepare(
    "INSERT INTO projects (id, user_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
  ).run(id, userId, name, now, now);
  return { id, userId, name, createdAt: now, updatedAt: now };
}

export function updateProject(userId: string, id: string, name: string): ProjectRow | null {
  db.prepare("UPDATE projects SET name = ?, updated_at = ? WHERE user_id = ? AND id = ?").run(
    name,
    Date.now(),
    userId,
    id,
  );
  return getProject(userId, id);
}

export function deleteProject(userId: string, id: string): boolean {
  const result = db.prepare("DELETE FROM projects WHERE user_id = ? AND id = ?").run(userId, id);
  return Number(result.changes) === 1;
}
