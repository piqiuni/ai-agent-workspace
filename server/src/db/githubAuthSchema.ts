import type { DatabaseSync } from "node:sqlite";

/**
 * Built-in public Client ID for the official "Sovrel" GitHub OAuth App
 * (Device Flow only; NEVER embed a `client_secret`).
 * Precedence: saved DB `clientId` -> `CODEX_HUB_GITHUB_CLIENT_ID` env -> this constant.
 */
export const DEFAULT_SOVREL_GITHUB_CLIENT_ID = "Ov23liywLIwBKWkAcW2y";

export interface GitHubOAuthLinkRow {
  userId: string;
  githubUserId: string;
  githubLogin: string;
  githubName: string | null;
  avatarUrl: string | null;
  linkedAt: number;
  updatedAt: number;
}

export interface GitHubAuthConfigRow {
  clientId: string;
  callbackUrl: string;
  updatedAt: number | null;
  updatedBy: string | null;
}

/**
 * Idempotent schema for GitHub Device Flow & OAuth account linking.
 *
 * Security invariant:
 * - Stores ONLY non-sensitive public metadata (OAuth App `client_id`,
 *   optional `callback_url`, and public GitHub user identity fields).
 * - NEVER stores `client_secret`, `device_code`, `access_token`, or
 *   `refresh_token` in SQLite.
 */
export function ensureGitHubAuthSchema(database: DatabaseSync): void {
  database.exec(`
CREATE TABLE IF NOT EXISTS github_oauth_links (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  github_user_id TEXT NOT NULL UNIQUE,
  github_login TEXT NOT NULL,
  github_name TEXT,
  avatar_url TEXT,
  linked_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_github_oauth_links_github_user_id
  ON github_oauth_links(github_user_id);

CREATE TABLE IF NOT EXISTS github_auth_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  client_id TEXT NOT NULL DEFAULT '',
  callback_url TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  updated_by TEXT REFERENCES users(id) ON DELETE SET NULL
);
`);
}

function rowToLink(row: Record<string, unknown>): GitHubOAuthLinkRow {
  return {
    userId: String(row.user_id),
    githubUserId: String(row.github_user_id),
    githubLogin: String(row.github_login),
    githubName: row.github_name === null || row.github_name === undefined ? null : String(row.github_name),
    avatarUrl: row.avatar_url === null || row.avatar_url === undefined ? null : String(row.avatar_url),
    linkedAt: Number(row.linked_at),
    updatedAt: Number(row.updated_at),
  };
}

export function getGitHubAuthConfig(database: DatabaseSync): GitHubAuthConfigRow {
  const row = database
    .prepare("SELECT client_id, callback_url, updated_at, updated_by FROM github_auth_config WHERE id = 1")
    .get() as Record<string, unknown> | undefined;
  if (!row) {
    return { clientId: "", callbackUrl: "", updatedAt: null, updatedBy: null };
  }
  return {
    clientId: String(row.client_id ?? ""),
    callbackUrl: String(row.callback_url ?? ""),
    updatedAt: row.updated_at === null || row.updated_at === undefined ? null : Number(row.updated_at),
    updatedBy: row.updated_by === null || row.updated_by === undefined ? null : String(row.updated_by),
  };
}

export function saveGitHubAuthConfig(
  database: DatabaseSync,
  input: { clientId: string; callbackUrl: string; updatedBy: string | null; now?: number },
): GitHubAuthConfigRow {
  const updatedAt = input.now ?? Date.now();
  database
    .prepare(
      `INSERT INTO github_auth_config (id, client_id, callback_url, updated_at, updated_by)
       VALUES (1, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         client_id = excluded.client_id,
         callback_url = excluded.callback_url,
         updated_at = excluded.updated_at,
         updated_by = excluded.updated_by`,
    )
    .run(input.clientId, input.callbackUrl, updatedAt, input.updatedBy);
  return {
    clientId: input.clientId,
    callbackUrl: input.callbackUrl,
    updatedAt,
    updatedBy: input.updatedBy,
  };
}

export function getGitHubLinkByUserId(database: DatabaseSync, userId: string): GitHubOAuthLinkRow | null {
  const row = database
    .prepare(
      `SELECT user_id, github_user_id, github_login, github_name, avatar_url, linked_at, updated_at
       FROM github_oauth_links
       WHERE user_id = ?`,
    )
    .get(userId) as Record<string, unknown> | undefined;
  return row ? rowToLink(row) : null;
}

export function getGitHubLinkByGitHubUserId(
  database: DatabaseSync,
  githubUserId: string,
): GitHubOAuthLinkRow | null {
  const row = database
    .prepare(
      `SELECT user_id, github_user_id, github_login, github_name, avatar_url, linked_at, updated_at
       FROM github_oauth_links
       WHERE github_user_id = ?`,
    )
    .get(githubUserId) as Record<string, unknown> | undefined;
  return row ? rowToLink(row) : null;
}

export class GitHubLinkConflictError extends Error {
  readonly code = "github_account_already_linked";
  constructor(message = "GitHub account is already linked to another user") {
    super(message);
    this.name = "GitHubLinkConflictError";
  }
}

export function upsertGitHubLink(
  database: DatabaseSync,
  input: {
    userId: string;
    githubUserId: string;
    githubLogin: string;
    githubName: string | null;
    avatarUrl: string | null;
    now?: number;
  },
): GitHubOAuthLinkRow {
  const existingByGitHub = getGitHubLinkByGitHubUserId(database, input.githubUserId);
  if (existingByGitHub && existingByGitHub.userId !== input.userId) {
    throw new GitHubLinkConflictError();
  }

  const now = input.now ?? Date.now();
  const existingForUser = getGitHubLinkByUserId(database, input.userId);
  const linkedAt =
    existingForUser && existingForUser.githubUserId === input.githubUserId
      ? existingForUser.linkedAt
      : now;

  database
    .prepare(
      `INSERT INTO github_oauth_links (
        user_id,
        github_user_id,
        github_login,
        github_name,
        avatar_url,
        linked_at,
        updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET
        github_user_id = excluded.github_user_id,
        github_login = excluded.github_login,
        github_name = excluded.github_name,
        avatar_url = excluded.avatar_url,
        linked_at = excluded.linked_at,
        updated_at = excluded.updated_at`,
    )
    .run(
      input.userId,
      input.githubUserId,
      input.githubLogin,
      input.githubName,
      input.avatarUrl,
      linkedAt,
      now,
    );

  return {
    userId: input.userId,
    githubUserId: input.githubUserId,
    githubLogin: input.githubLogin,
    githubName: input.githubName,
    avatarUrl: input.avatarUrl,
    linkedAt,
    updatedAt: now,
  };
}

export function deleteGitHubLinkByUserId(database: DatabaseSync, userId: string): boolean {
  const result = database
    .prepare("DELETE FROM github_oauth_links WHERE user_id = ?")
    .run(userId) as { changes?: number };
  return Number(result.changes ?? 0) > 0;
}
