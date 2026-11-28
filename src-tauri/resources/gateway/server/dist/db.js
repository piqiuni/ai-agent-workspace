import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ensureDataDir, env } from "./env.js";
ensureDataDir();
export const db = new DatabaseSync(path.join(env.dataDir, "hub.db"));
db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS hosts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  config TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS login_attempts (
  username TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  revoked INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS services (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  port INTEGER NOT NULL,
  label TEXT NOT NULL,
  host_label TEXT NOT NULL UNIQUE,
  token TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE TABLE IF NOT EXISTS operations (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  operation_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'completed', 'unknown')),
  response_status INTEGER,
  response_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, operation_id)
);
CREATE INDEX IF NOT EXISTS idx_operations_updated_at ON operations(updated_at);
`);
function rowToUser(row) {
    return {
        id: String(row.id),
        username: String(row.username),
        role: String(row.role) === "admin" ? "admin" : "member",
        createdAt: Number(row.created_at),
    };
}
export function listUsers() {
    return db.prepare("SELECT * FROM users ORDER BY created_at ASC").all().map(rowToUser);
}
export function findUserByName(username) {
    const row = db.prepare("SELECT * FROM users WHERE username = ?").get(username);
    return row ? rowToUser(row) : null;
}
export function findUserById(id) {
    const row = db.prepare("SELECT * FROM users WHERE id = ?").get(id);
    return row ? rowToUser(row) : null;
}
export function passwordHashOf(username) {
    const row = db.prepare("SELECT password_hash FROM users WHERE username = ?").get(username);
    return row ? String(row.password_hash) : null;
}
export function createUser(input) {
    const now = Date.now();
    db.prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)").run(input.id, input.username, input.passwordHash, input.role, now);
    return { id: input.id, username: input.username, role: input.role, createdAt: now };
}
export function createInitialAdmin(input) {
    db.exec("BEGIN IMMEDIATE");
    try {
        if (db.prepare("SELECT 1 FROM users LIMIT 1").get()) {
            db.exec("COMMIT");
            return null;
        }
        const user = createUser({ ...input, role: "admin" });
        db.exec("COMMIT");
        return user;
    }
    catch (error) {
        db.exec("ROLLBACK");
        throw error;
    }
}
export function setPassword(username, passwordHash) {
    db.prepare("UPDATE users SET password_hash = ? WHERE username = ?").run(passwordHash, username);
}
export function deleteUser(id) {
    db.prepare("DELETE FROM users WHERE id = ?").run(id);
}
function rowToOperation(row) {
    return {
        userId: String(row.user_id),
        operationId: String(row.operation_id),
        requestHash: String(row.request_hash),
        state: String(row.state),
        responseStatus: row.response_status === null ? null : Number(row.response_status),
        responseJson: row.response_json === null ? null : String(row.response_json),
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
    };
}
export function getIdempotencyOperation(userId, operationId) {
    const row = db
        .prepare("SELECT * FROM operations WHERE user_id = ? AND operation_id = ?")
        .get(userId, operationId);
    return row ? rowToOperation(row) : null;
}
export function insertIdempotencyOperation(userId, operationId, requestHash) {
    const now = Date.now();
    const result = db
        .prepare(`INSERT OR IGNORE INTO operations
       (user_id, operation_id, request_hash, state, created_at, updated_at)
       VALUES (?, ?, ?, 'pending', ?, ?)`)
        .run(userId, operationId, requestHash, now, now);
    return Number(result.changes) === 1;
}
export function completeIdempotencyOperation(userId, operationId, status, responseJson) {
    db.prepare(`UPDATE operations
     SET state = 'completed', response_status = ?, response_json = ?, updated_at = ?
     WHERE user_id = ? AND operation_id = ? AND state = 'pending'`).run(status, responseJson, Date.now(), userId, operationId);
}
export function markIdempotencyOperationUnknown(userId, operationId) {
    db.prepare(`UPDATE operations
     SET state = 'unknown', updated_at = ?
     WHERE user_id = ? AND operation_id = ? AND state = 'pending'`).run(Date.now(), userId, operationId);
}
export function pruneIdempotencyOperations(before) {
    db.prepare("DELETE FROM operations WHERE updated_at < ?").run(before);
}
function rowToHost(row) {
    return {
        id: String(row.id),
        userId: String(row.user_id),
        config: JSON.parse(String(row.config)),
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
    };
}
export function listHosts(userId) {
    const rows = db
        .prepare("SELECT * FROM hosts WHERE user_id = ? ORDER BY created_at ASC")
        .all(userId);
    return rows.map(rowToHost);
}
export function getHost(userId, id) {
    const row = db.prepare("SELECT * FROM hosts WHERE user_id = ? AND id = ?").get(userId, id);
    return row ? rowToHost(row) : null;
}
export function insertHost(userId, id, config) {
    const now = Date.now();
    db.prepare("INSERT INTO hosts (id, user_id, config, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(id, userId, JSON.stringify(config), now, now);
    return { id, userId, config, createdAt: now, updatedAt: now };
}
export function updateHost(userId, id, config) {
    db.prepare("UPDATE hosts SET config = ?, updated_at = ? WHERE user_id = ? AND id = ?").run(JSON.stringify(config), Date.now(), userId, id);
    return getHost(userId, id);
}
export function deleteHost(userId, id) {
    db.prepare("DELETE FROM hosts WHERE user_id = ? AND id = ?").run(userId, id);
}
export function noteLoginAttempt(username) {
    const now = Date.now();
    db.prepare("INSERT INTO login_attempts (username, at) VALUES (?, ?)").run(username, now);
    db.prepare("DELETE FROM login_attempts WHERE at < ?").run(now - 3600_000);
}
export function recentLoginAttempts(username, windowMs) {
    const row = db
        .prepare("SELECT COUNT(*) AS n FROM login_attempts WHERE username = ? AND at > ?")
        .get(username, Date.now() - windowMs);
    return Number(row?.n ?? 0);
}
function rowToAgent(row) {
    return {
        id: String(row.id),
        userId: String(row.user_id),
        name: String(row.name),
        createdAt: Number(row.created_at),
        lastSeenAt: row.last_seen_at == null ? null : Number(row.last_seen_at),
        revoked: Number(row.revoked) === 1,
    };
}
export function insertAgent(userId, id, name, tokenHash) {
    const now = Date.now();
    db.prepare("INSERT INTO agents (id, user_id, name, token_hash, created_at, revoked) VALUES (?, ?, ?, ?, ?, 0)").run(id, userId, name, tokenHash, now);
    return { id, userId, name, createdAt: now, lastSeenAt: null, revoked: false };
}
export function listAgents(userId) {
    const rows = db
        .prepare("SELECT * FROM agents WHERE user_id = ? ORDER BY created_at ASC")
        .all(userId);
    return rows.map(rowToAgent);
}
export function getAgent(id) {
    const row = db.prepare("SELECT * FROM agents WHERE id = ?").get(id);
    return row ? rowToAgent(row) : null;
}
export function agentForTokenHash(tokenHash) {
    const row = db
        .prepare("SELECT * FROM agents WHERE token_hash = ? AND revoked = 0")
        .get(tokenHash);
    return row ? rowToAgent(row) : null;
}
export function touchAgent(id) {
    db.prepare("UPDATE agents SET last_seen_at = ? WHERE id = ?").run(Date.now(), id);
}
export function revokeAgent(id) {
    db.prepare("DELETE FROM agents WHERE id = ?").run(id);
}
export function agentsForUserCount(userId) {
    const row = db
        .prepare("SELECT COUNT(*) AS n FROM agents WHERE user_id = ? AND revoked = 0")
        .get(userId);
    return Number(row?.n ?? 0);
}
function rowToService(row) {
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
export function listServiceRows(userId, hostId) {
    const rows = (hostId
        ? db
            .prepare("SELECT * FROM services WHERE user_id = ? AND host_id = ? ORDER BY created_at DESC")
            .all(userId, hostId)
        : db
            .prepare("SELECT * FROM services WHERE user_id = ? ORDER BY created_at DESC")
            .all(userId));
    return rows.map(rowToService);
}
export function findServiceByHostPort(userId, hostId, port) {
    const row = db
        .prepare("SELECT * FROM services WHERE user_id = ? AND host_id = ? AND port = ?")
        .get(userId, hostId, port);
    return row ? rowToService(row) : null;
}
export function findServiceByHostLabel(hostLabel) {
    const row = db
        .prepare("SELECT * FROM services WHERE host_label = ?")
        .get(hostLabel);
    return row ? rowToService(row) : null;
}
export function findServiceRow(userId, id) {
    const row = db
        .prepare("SELECT * FROM services WHERE user_id = ? AND id = ?")
        .get(userId, id);
    return row ? rowToService(row) : null;
}
export function insertServiceRow(input) {
    const createdAt = Date.now();
    db.prepare("INSERT INTO services (id, user_id, host_id, port, label, host_label, token, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)").run(input.id, input.userId, input.hostId, input.port, input.label, input.hostLabel, input.token, createdAt);
    return {
        ...input,
        createdAt,
        lastUsedAt: null,
    };
}
export function deleteServiceRow(userId, id) {
    const row = findServiceRow(userId, id);
    if (!row)
        return false;
    db.prepare("DELETE FROM services WHERE user_id = ? AND id = ?").run(userId, id);
    return true;
}
export function touchServiceRow(id) {
    db.prepare("UPDATE services SET last_used_at = ? WHERE id = ?").run(Date.now(), id);
}
//# sourceMappingURL=db.js.map