import { db, rollbackAndRethrow } from "./core.js";

export type Role = "admin" | "member";

export interface User {
  id: string;
  username: string;
  role: Role;
  createdAt: number;
}

function rowToUser(row: Record<string, unknown>): User {
  return {
    id: String(row.id),
    username: String(row.username),
    role: String(row.role) === "admin" ? "admin" : "member",
    createdAt: Number(row.created_at),
  };
}

export function listUsers(): User[] {
  return (db.prepare("SELECT * FROM users ORDER BY created_at ASC").all() as Record<string, unknown>[]).map(
    rowToUser,
  );
}

export function findUserByName(username: string): User | null {
  const row = db.prepare("SELECT * FROM users WHERE username = ?").get(username) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToUser(row) : null;
}

export function findUserById(id: string): User | null {
  const row = db.prepare("SELECT * FROM users WHERE id = ?").get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToUser(row) : null;
}

export function passwordHashOf(username: string): string | null {
  const row = db.prepare("SELECT password_hash FROM users WHERE username = ?").get(username) as
    | Record<string, unknown>
    | undefined;
  return row ? String(row.password_hash) : null;
}

export function createUser(input: {
  id: string;
  username: string;
  passwordHash: string;
  role: Role;
}): User {
  const now = Date.now();
  db.prepare(
    "INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)",
  ).run(input.id, input.username, input.passwordHash, input.role, now);
  return { id: input.id, username: input.username, role: input.role, createdAt: now };
}

export function createInitialAdmin(input: {
  id: string;
  username: string;
  passwordHash: string;
}): User | null {
  db.exec("BEGIN IMMEDIATE");
  try {
    if (db.prepare("SELECT 1 FROM users LIMIT 1").get()) {
      db.exec("COMMIT");
      return null;
    }
    const user = createUser({ ...input, role: "admin" });
    db.exec("COMMIT");
    return user;
  } catch (error) {
    rollbackAndRethrow(error);
  }
}

export function setPassword(username: string, passwordHash: string): void {
  db.prepare("UPDATE users SET password_hash = ? WHERE username = ?").run(passwordHash, username);
}

export function deleteUser(id: string): void {
  db.prepare("DELETE FROM users WHERE id = ?").run(id);
}
