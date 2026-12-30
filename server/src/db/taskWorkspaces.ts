import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { db, inImmediateTransaction } from "./core.js";
import { getHost } from "./hosts.js";
import { ensureLocalWorkspaceForCwd } from "../hostPathScope.js";
import type { ProviderId } from "../contracts.js";

export interface TaskWorkspaceSessionRow {
  workspaceId: string; hostId: string; sessionId: string;
  provider: ProviderId; sortOrder: number; addedAt: number;
}

/**
 * Subtask (task workspace) row.
 *
 * Data model invariant: each subtask maps 1:1 to at most one Git worktree
 * (`branchName` + `worktreePath`). Users needing multiple concurrent worktrees
 * should create separate subtasks rather than binding multiple worktrees here.
 */
export interface TaskWorkspaceRow {
  id: string; userId: string; hostId: string; projectCwd: string; title: string;
  branchName: string | null; worktreePath: string | null; tags: string[];
  archived: boolean; pinned: boolean; createdAt: number; updatedAt: number;
  sessions: TaskWorkspaceSessionRow[];
}

export interface CreateTaskWorkspaceInput {
  id?: string; userId: string; hostId: string; projectCwd: string; title: string;
  branchName?: string | null; worktreePath?: string | null; tags?: string[];
  archived?: boolean; pinned?: boolean; createdAt?: number; updatedAt?: number;
  initialSessions?: Array<{ hostId?: string; sessionId: string; provider?: ProviderId; sortOrder?: number; addedAt?: number }>;
}

export interface UpdateTaskWorkspacePatch {
  title?: string; branchName?: string | null; worktreePath?: string | null;
  tags?: string[]; archived?: boolean; pinned?: boolean;
}

interface RawWorkspace {
  id: string; user_id: string; host_id: string; project_cwd: string; title: string;
  branch_name: string | null; worktree_path: string | null; tags_json: string;
  archived: number; pinned: number; created_at: number; updated_at: number;
}
interface RawSession {
  workspace_id: string; host_id: string; session_id: string;
  provider: string; sort_order: number; added_at: number;
}

const WS_COLS =
  "id, user_id, host_id, project_cwd, title, branch_name, worktree_path, tags_json, archived, pinned, created_at, updated_at";
const VALID_PROVIDERS = new Set<ProviderId>(["codex", "agy", "claude-code"]);
const normalizeProvider = (value: unknown): ProviderId =>
  typeof value === "string" && VALID_PROVIDERS.has(value as ProviderId)
    ? (value as ProviderId)
    : "codex";

export function normalizeTaskWorkspaceTags(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of input) {
    if (typeof item !== "string") continue;
    const clean = item.trim().slice(0, 32);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 20) break;
  }
  return out;
}

function parseTagsJson(raw: string): string[] {
  try {
    return normalizeTaskWorkspaceTags(JSON.parse(raw) as unknown);
  } catch {
    return [];
  }
}

export function ensureTaskWorkspacesSchema(database: DatabaseSync = db): void {
  database.exec(`
CREATE TABLE IF NOT EXISTS task_workspaces (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  project_cwd TEXT NOT NULL,
  title TEXT NOT NULL,
  branch_name TEXT,
  worktree_path TEXT,
  tags_json TEXT NOT NULL DEFAULT '[]',
  archived INTEGER NOT NULL DEFAULT 0,
  pinned INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_task_workspaces_user_host
  ON task_workspaces(user_id, host_id, archived, pinned, updated_at);
CREATE TABLE IF NOT EXISTS task_workspace_sessions (
  workspace_id TEXT NOT NULL REFERENCES task_workspaces(id) ON DELETE CASCADE,
  host_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT 'codex',
  sort_order INTEGER NOT NULL DEFAULT 0,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, host_id, session_id)
);
CREATE INDEX IF NOT EXISTS idx_task_workspace_sessions_session
  ON task_workspace_sessions(host_id, session_id);
`);
}

function hydrateWorkspaces(rows: RawWorkspace[]): TaskWorkspaceRow[] {
  if (rows.length === 0) return [];
  const placeholders = rows.map(() => "?").join(", ");
  const sessionRows = db
    .prepare(
      `SELECT workspace_id, host_id, session_id, provider, sort_order, added_at
       FROM task_workspace_sessions WHERE workspace_id IN (${placeholders})
       ORDER BY sort_order ASC, added_at ASC`,
    )
    .all(...rows.map((r) => r.id)) as unknown as RawSession[];

  const byWs = new Map<string, TaskWorkspaceSessionRow[]>();
  for (const row of sessionRows) {
    const list = byWs.get(row.workspace_id) ?? [];
    list.push({
      workspaceId: row.workspace_id,
      hostId: row.host_id,
      sessionId: row.session_id,
      provider: normalizeProvider(row.provider),
      sortOrder: Number(row.sort_order ?? 0),
      addedAt: Number(row.added_at ?? 0),
    });
    byWs.set(row.workspace_id, list);
  }

  return rows.map((row) => ({
    id: row.id,
    userId: row.user_id,
    hostId: row.host_id,
    projectCwd: row.project_cwd,
    title: row.title,
    branchName: row.branch_name ?? null,
    worktreePath: row.worktree_path ?? null,
    tags: parseTagsJson(row.tags_json),
    archived: row.archived === 1,
    pinned: row.pinned === 1,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    sessions: byWs.get(row.id) ?? [],
  }));
}

export function listTaskWorkspaces(
  userId: string,
  options: { hostId?: string; includeArchived?: boolean } = {},
): TaskWorkspaceRow[] {
  const clauses = ["user_id = ?"];
  const params: Array<string | number> = [userId];
  if (options.hostId) {
    clauses.push("host_id = ?");
    params.push(options.hostId);
  }
  if (!options.includeArchived) clauses.push("archived = 0");
  const rows = db
    .prepare(
      `SELECT ${WS_COLS} FROM task_workspaces WHERE ${clauses.join(" AND ")}
       ORDER BY pinned DESC, updated_at DESC, created_at DESC`,
    )
    .all(...params) as unknown as RawWorkspace[];
  return hydrateWorkspaces(rows);
}

export function getTaskWorkspace(userId: string, id: string): TaskWorkspaceRow | null {
  const row = db
    .prepare(`SELECT ${WS_COLS} FROM task_workspaces WHERE user_id = ? AND id = ?`)
    .get(userId, id) as unknown as RawWorkspace | undefined;
  return row ? hydrateWorkspaces([row])[0] ?? null : null;
}

function verifyLocalTaskWorkspaceDirs(
  userId: string,
  hostId: string,
  projectCwd: string,
  worktreePath?: string | null,
): void {
  const host = getHost(userId, hostId);
  if (!host || host.config.kind !== "local") return;
  for (const dir of [projectCwd, worktreePath]) {
    if (!dir || !dir.trim()) continue;
    try {
      ensureLocalWorkspaceForCwd(userId, host, dir);
    } catch {
      /* synthetic or missing directory in tests stays non-fatal */
    }
  }
}

export function createTaskWorkspace(input: CreateTaskWorkspaceInput): TaskWorkspaceRow {
  const id = input.id?.trim() || crypto.randomUUID();
  const now = Date.now();
  const createdAt = input.createdAt ?? now;
  const run = () => {
    db.prepare(
      `INSERT INTO task_workspaces (${WS_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id, input.userId, input.hostId, input.projectCwd, input.title.trim().slice(0, 140),
      input.branchName?.trim().slice(0, 120) || null, input.worktreePath?.trim() || null,
      JSON.stringify(normalizeTaskWorkspaceTags(input.tags ?? [])),
      input.archived ? 1 : 0, input.pinned ? 1 : 0, createdAt, input.updatedAt ?? createdAt,
    );
    if (input.initialSessions?.length) {
      const stmt = db.prepare(
        `INSERT OR IGNORE INTO task_workspace_sessions
         (workspace_id, host_id, session_id, provider, sort_order, added_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      input.initialSessions.forEach((session, index) => {
        const sid = session.sessionId.trim();
        if (sid) {
          stmt.run(
            id, session.hostId?.trim() || input.hostId, sid,
            normalizeProvider(session.provider), session.sortOrder ?? index, session.addedAt ?? now,
          );
        }
      });
    }
    if (!input.archived) {
      verifyLocalTaskWorkspaceDirs(input.userId, input.hostId, input.projectCwd, input.worktreePath);
    }
    return getTaskWorkspace(input.userId, id)!;
  };
  return db.isTransaction ? run() : inImmediateTransaction(run);
}

export function insertTaskWorkspaceIfMissing(input: CreateTaskWorkspaceInput): boolean {
  const id = input.id?.trim();
  if (!id) return false;
  const now = Date.now();
  const createdAt = input.createdAt ?? now;
  const result = db
    .prepare(
      `INSERT OR IGNORE INTO task_workspaces (${WS_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id, input.userId, input.hostId, input.projectCwd, input.title.trim().slice(0, 140),
      input.branchName?.trim().slice(0, 120) || null, input.worktreePath?.trim() || null,
      JSON.stringify(normalizeTaskWorkspaceTags(input.tags ?? [])),
      input.archived ? 1 : 0, input.pinned ? 1 : 0, createdAt, input.updatedAt ?? createdAt,
    );
  if (!input.archived) {
    verifyLocalTaskWorkspaceDirs(input.userId, input.hostId, input.projectCwd, input.worktreePath);
  }
  return Number(result.changes ?? 0) > 0;
}

/**
 * Propagate external archival (for example from Paseo) onto an existing
 * task workspace row without overwriting user renames, tags, or pins.
 */
export function syncExternalTaskWorkspaceArchive(
  userId: string,
  id: string,
  archived: boolean,
): boolean {
  if (!archived) return false;
  const result = db
    .prepare(
      `UPDATE task_workspaces
       SET archived = 1, updated_at = ?
       WHERE user_id = ? AND id = ? AND archived = 0`,
    )
    .run(Date.now(), userId, id);
  return Number(result.changes ?? 0) > 0;
}

/**
 * Heal legacy external (`paseo:`) rows whose stored `worktree_path` erroneously
 * pointed at the main repo checkout (or a symlink alias to it), preserving
 * user-owned title/tags/pin and keeping `branch_name` intact.
 */
export function reconcileExternalTaskWorkspaceWorktree(
  userId: string,
  id: string,
  patch: { worktreePath: string | null; branchName?: string | null },
): boolean {
  const existing = getTaskWorkspace(userId, id);
  if (!existing) return false;
  const nextWorktree = patch.worktreePath?.trim() || null;
  const nextBranch =
    patch.branchName !== undefined
      ? patch.branchName?.trim().slice(0, 120) || existing.branchName
      : existing.branchName;
  if (existing.worktreePath === nextWorktree && existing.branchName === nextBranch) {
    return false;
  }
  const result = db
    .prepare(
      `UPDATE task_workspaces
       SET worktree_path = ?, branch_name = ?, updated_at = ?
       WHERE user_id = ? AND id = ?`,
    )
    .run(nextWorktree, nextBranch, Date.now(), userId, id);
  return Number(result.changes ?? 0) > 0;
}

export function updateTaskWorkspace(
  userId: string,
  id: string,
  patch: UpdateTaskWorkspacePatch,
): TaskWorkspaceRow | null {
  const existing = getTaskWorkspace(userId, id);
  if (!existing) return null;
  db.prepare(
    `UPDATE task_workspaces
     SET title = ?, branch_name = ?, worktree_path = ?, tags_json = ?, archived = ?, pinned = ?, updated_at = ?
     WHERE user_id = ? AND id = ?`,
  ).run(
    patch.title !== undefined ? patch.title.trim().slice(0, 140) || existing.title : existing.title,
    patch.branchName !== undefined ? patch.branchName?.trim().slice(0, 120) || null : existing.branchName,
    patch.worktreePath !== undefined ? patch.worktreePath?.trim() || null : existing.worktreePath,
    JSON.stringify(patch.tags !== undefined ? normalizeTaskWorkspaceTags(patch.tags) : existing.tags),
    (patch.archived !== undefined ? Boolean(patch.archived) : existing.archived) ? 1 : 0,
    (patch.pinned !== undefined ? Boolean(patch.pinned) : existing.pinned) ? 1 : 0,
    Date.now(), userId, id,
  );
  return getTaskWorkspace(userId, id);
}

export function deleteTaskWorkspace(userId: string, id: string): boolean {
  const result = db
    .prepare("DELETE FROM task_workspaces WHERE user_id = ? AND id = ?")
    .run(userId, id);
  return Number(result.changes ?? 0) > 0;
}

export function bindTaskWorkspaceSession(
  userId: string,
  workspaceId: string,
  input: { hostId?: string; sessionId: string; provider?: ProviderId; sortOrder?: number; addedAt?: number },
): TaskWorkspaceRow | null {
  const existing = getTaskWorkspace(userId, workspaceId);
  if (!existing) return null;
  const sessionId = input.sessionId.trim();
  if (!sessionId) return existing;
  const hostId = input.hostId?.trim() || existing.hostId;
  const nextOrder =
    input.sortOrder ??
    (existing.sessions.length > 0 ? Math.max(...existing.sessions.map((e) => e.sortOrder)) + 1 : 0);
  const now = input.addedAt ?? Date.now();
  const apply = () => {
    db.prepare(
      `INSERT INTO task_workspace_sessions (workspace_id, host_id, session_id, provider, sort_order, added_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id, host_id, session_id) DO UPDATE SET provider = excluded.provider`,
    ).run(workspaceId, hostId, sessionId, normalizeProvider(input.provider), nextOrder, now);
    db.prepare("UPDATE task_workspaces SET updated_at = ? WHERE user_id = ? AND id = ?")
      .run(Math.max(existing.updatedAt, now), userId, workspaceId);
  };
  if (db.isTransaction) apply();
  else inImmediateTransaction(apply);
  return getTaskWorkspace(userId, workspaceId);
}

export function unbindTaskWorkspaceSession(
  userId: string,
  workspaceId: string,
  hostId: string,
  sessionId: string,
): TaskWorkspaceRow | null {
  const existing = getTaskWorkspace(userId, workspaceId);
  if (!existing) return null;
  db.prepare(
    "DELETE FROM task_workspace_sessions WHERE workspace_id = ? AND host_id = ? AND session_id = ?",
  ).run(workspaceId, hostId, sessionId);
  return getTaskWorkspace(userId, workspaceId);
}
