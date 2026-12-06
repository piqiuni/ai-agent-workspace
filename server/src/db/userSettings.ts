import type { DatabaseSync } from "node:sqlite";
import { db } from "./core.js";

export type ClaudeResumeMode = "turn-resume" | "pty-only";

export const DEFAULT_CLAUDE_RESUME_MODE: ClaudeResumeMode = "turn-resume";
export const CLAUDE_RESUME_MODE_KEY = "claude_resume_mode";

export function ensureUserSettingsSchema(database: DatabaseSync): void {
  database.exec(`
CREATE TABLE IF NOT EXISTS user_settings (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, key)
);
`);
}

export function isClaudeResumeMode(value: unknown): value is ClaudeResumeMode {
  return value === "turn-resume" || value === "pty-only";
}

export function getUserSetting(userId: string, key: string): string | null {
  const row = db
    .prepare("SELECT value FROM user_settings WHERE user_id = ? AND key = ?")
    .get(userId, key) as { value?: unknown } | undefined;
  return typeof row?.value === "string" ? row.value : null;
}

export function setUserSetting(userId: string, key: string, value: string): void {
  const now = Date.now();
  db.prepare(
    `INSERT INTO user_settings (user_id, key, value, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id, key) DO UPDATE SET
       value = excluded.value,
       updated_at = excluded.updated_at`,
  ).run(userId, key, value, now);
}

export function getUserClaudeResumeMode(userId: string): ClaudeResumeMode {
  const stored = getUserSetting(userId, CLAUDE_RESUME_MODE_KEY);
  return isClaudeResumeMode(stored) ? stored : DEFAULT_CLAUDE_RESUME_MODE;
}

export function setUserClaudeResumeMode(
  userId: string,
  mode: ClaudeResumeMode,
): ClaudeResumeMode {
  setUserSetting(userId, CLAUDE_RESUME_MODE_KEY, mode);
  return mode;
}
