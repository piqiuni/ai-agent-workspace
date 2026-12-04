import { db } from "./core.js";

export function noteLoginAttempt(username: string): void {
  const now = Date.now();
  db.prepare("INSERT INTO login_attempts (username, at) VALUES (?, ?)").run(username, now);
  db.prepare("DELETE FROM login_attempts WHERE at < ?").run(now - 3600_000);
}

export function recentLoginAttempts(username: string, windowMs: number): number {
  const row = db
    .prepare("SELECT COUNT(*) AS n FROM login_attempts WHERE username = ? AND at > ?")
    .get(username, Date.now() - windowMs) as Record<string, unknown> | undefined;
  return Number(row?.n ?? 0);
}
