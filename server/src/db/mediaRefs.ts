import crypto from "node:crypto";
import { db } from "./core.js";

export type MediaRefScope = "upload" | "workspace" | "local-artifact";

export interface MediaRefRow {
  token: string;
  userId: string;
  hostId: string;
  /** `upload` is a trusted Hub-written file; `workspace` points inside a verified mapping. */
  scope: MediaRefScope;
  workspaceId: string | null;
  sessionId: string | null;
  deviceId: string | null;
  connectionId: string | null;
  connectionEpoch: string | null;
  path: string;
  cwd: string | null;
  kind: string;
  mime: string | null;
  name: string | null;
  size: number | null;
  createdAt: number;
  expiresAt: number;
}

const MEDIA_REF_TTL_MS = Math.max(
  60_000,
  Number(process.env.CODEX_HUB_MEDIA_REF_TTL_MS || 30 * 24 * 3600_000),
);

function rowToMediaRef(row: Record<string, unknown>): MediaRefRow {
  const rawScope = String(row.scope);
  return {
    token: String(row.token),
    userId: String(row.user_id),
    hostId: String(row.host_id),
    scope:
      rawScope === "workspace"
        ? "workspace"
        : rawScope === "local-artifact"
          ? "local-artifact"
          : "upload",
    workspaceId: row.workspace_id == null ? null : String(row.workspace_id),
    sessionId: row.session_id == null ? null : String(row.session_id),
    deviceId: row.device_id == null ? null : String(row.device_id),
    connectionId: row.connection_id == null ? null : String(row.connection_id),
    connectionEpoch:
      row.connection_epoch == null ? null : String(row.connection_epoch),
    path: String(row.path),
    cwd: row.cwd == null ? null : String(row.cwd),
    kind: String(row.kind),
    mime: row.mime == null ? null : String(row.mime),
    name: row.name == null ? null : String(row.name),
    size: row.size == null ? null : Number(row.size),
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
  };
}

/**
 * Mint or reuse an opaque media token for one (user, host, path) reference.
 * Reuse keeps transcript polling from growing the table and keeps URLs stable
 * across polls. Tokens live in SQLite, so they survive a Gateway restart.
 */
export function ensureMediaRef(input: {
  userId: string;
  hostId: string;
  scope?: MediaRefScope;
  workspaceId?: string | null;
  sessionId?: string | null;
  deviceId?: string | null;
  connectionId?: string | null;
  connectionEpoch?: string | null;
  path: string;
  cwd?: string | null;
  kind: string;
  mime?: string | null;
  name?: string | null;
  size?: number | null;
}): MediaRefRow {
  const scope: MediaRefScope =
    input.scope === "workspace"
      ? "workspace"
      : input.scope === "local-artifact"
        ? "local-artifact"
        : "upload";
  const workspaceId = input.workspaceId ?? null;
  const sessionId = input.sessionId ?? null;
  const deviceId = input.deviceId ?? null;
  const connectionId = input.connectionId ?? null;
  const connectionEpoch = input.connectionEpoch ?? null;
  if (scope === "workspace" && !workspaceId) {
    throw new Error("workspace media refs require a workspace id");
  }
  const now = Date.now();
  const existing = db
    .prepare(
      "SELECT * FROM media_refs WHERE user_id = ? AND host_id = ? AND path = ? AND expires_at > ?",
    )
    .get(input.userId, input.hostId, input.path, now) as Record<string, unknown> | undefined;
  if (existing) {
    const row = rowToMediaRef(existing);
    // A token minted for a weaker scope must not be reused for a scoped
    // request, and a stale workspace token must not survive a re-mint.
    if (
      row.scope === scope &&
      row.workspaceId === workspaceId &&
      row.sessionId === sessionId &&
      row.deviceId === deviceId &&
      row.connectionId === connectionId &&
      row.connectionEpoch === connectionEpoch
    ) {
      if (input.size != null && row.size !== input.size) {
        db.prepare("UPDATE media_refs SET size = ? WHERE token = ?").run(input.size, row.token);
        return { ...row, size: input.size };
      }
      return row;
    }
    db.prepare("DELETE FROM media_refs WHERE token = ?").run(row.token);
  }

  // An expired row blocks the unique (user, host, path) key until replaced.
  db.prepare("DELETE FROM media_refs WHERE user_id = ? AND host_id = ? AND path = ?").run(
    input.userId,
    input.hostId,
    input.path,
  );
  const token = crypto.randomBytes(24).toString("base64url");
  const expiresAt = now + MEDIA_REF_TTL_MS;
  db.prepare(
    `INSERT INTO media_refs
      (token, user_id, host_id, scope, workspace_id, session_id, device_id,
       connection_id, connection_epoch, path, cwd, kind, mime, name, size,
       created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    token,
    input.userId,
    input.hostId,
    scope,
    workspaceId,
    sessionId,
    deviceId,
    connectionId,
    connectionEpoch,
    input.path,
    input.cwd ?? null,
    input.kind,
    input.mime ?? null,
    input.name ?? null,
    input.size ?? null,
    now,
    expiresAt,
  );
  return {
    token,
    userId: input.userId,
    hostId: input.hostId,
    scope,
    workspaceId,
    sessionId,
    deviceId,
    connectionId,
    connectionEpoch,
    path: input.path,
    cwd: input.cwd ?? null,
    kind: input.kind,
    mime: input.mime ?? null,
    name: input.name ?? null,
    size: input.size ?? null,
    createdAt: now,
    expiresAt,
  };
}

export function getMediaRef(token: string): MediaRefRow | null {
  const row = db.prepare("SELECT * FROM media_refs WHERE token = ?").get(token) as
    | Record<string, unknown>
    | undefined;
  if (!row) return null;
  const ref = rowToMediaRef(row);
  if (ref.expiresAt <= Date.now()) {
    db.prepare("DELETE FROM media_refs WHERE token = ?").run(token);
    return null;
  }
  return ref;
}

/** Host identity changed: old paths may now point at a different machine. */
export function deleteMediaRefsForHost(userId: string, hostId: string): void {
  db.prepare("DELETE FROM media_refs WHERE user_id = ? AND host_id = ?").run(userId, hostId);
}

/** Workspace deleted or re-verified: its scoped media tokens no longer apply. */
export function deleteMediaRefsForWorkspace(userId: string, workspaceId: string): void {
  db.prepare("DELETE FROM media_refs WHERE user_id = ? AND workspace_id = ?").run(
    userId,
    workspaceId,
  );
}
