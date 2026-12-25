import crypto from "node:crypto";
import type {
  HostCaseSensitivity,
  HostPathErrorCode,
  HostPlatform,
  PathMapping,
  PathMappingState,
  ProviderId,
} from "../contracts.js";
import {
  PROVIDER_RUNTIME_CAPABILITY_EVIDENCE_MAX_AGE_MS,
  parseProviderRuntimeCapabilityEvidence,
  type ProviderRuntimeCapabilityEvidenceV1,
} from "../delegationRuntime.js";
import {
  db,
  dbDiagnosticCode,
  inImmediateTransaction,
  logDbDiagnostic,
  parseJsonSafe,
} from "./core.js";
import {
  workspacePathIdentity,
  workspacePathIdentityForMapping,
  workspacePathIdentityKey,
} from "../workspacePathIdentity.js";
import { reconcileWorkspaceIdentities } from "./workspaceIdentityMigration.js";
import {
  workspaceReferenceSnapshot,
  WorkspaceReferenceError,
} from "./workspaceReferences.js";

export interface HostConfig {
  name: string;
  kind: "local" | "ssh" | "ws" | "agent";
  /** Adapter-reported semantics, not browser-writable HostInput; omitted means unknown. */
  platform?: HostPlatform;
  caseSensitivity?: HostCaseSensitivity;
  homePath?: string;
  sshTarget?: string;
  sshPort?: number;
  sshKeyPath?: string;
  sshKnownHostsPath?: string;
  codexSshTransport?: "proxy" | "managed-websocket";
  wsUrl?: string;
  codexHome?: string;
  codexBin?: string;
  claudeBin?: string;
  agyBin?: string;
  claudeHome?: string;
  proxySocket?: string;
  agentId?: string;
  agentAlias?: string;
  providers?: string[];
  enabled?: boolean;
}

export interface HostRow {
  id: string;
  userId: string;
  config: HostConfig;
  createdAt: number;
  updatedAt: number;
}

export interface WorkspaceRow {
  id: string;
  userId: string;
  projectId: string | null;
  hostId: string;
  cwd: string;
  branch: string | null;
  kind: "checkout" | "worktree";
  parentWorkspaceId: string | null;
  pinned?: boolean;
  archived?: boolean;
  archivedAt?: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface PathMappingRow extends PathMapping {
  userId: string;
  createdAt: number;
  updatedAt: number;
}

export interface InsertWorkspaceInput {
  id: string;
  userId: string;
  projectId: string | null;
  hostId: string;
  cwd: string;
  branch: string | null;
  kind: "checkout" | "worktree";
  parentWorkspaceId: string | null;
}

export class WorkspacePathConflictError extends Error {
  readonly code = "workspace_path_conflict";

  constructor(
    readonly existingWorkspaceId: string,
    message = "workspace path is already registered on this host",
  ) {
    super(message);
    this.name = "WorkspacePathConflictError";
  }
}

function rowToWorkspace(row: Record<string, unknown>): WorkspaceRow {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    projectId: row.project_id == null ? null : String(row.project_id),
    hostId: String(row.host_id),
    cwd: String(row.cwd),
    branch: row.branch == null ? null : String(row.branch),
    kind: String(row.kind) === "worktree" ? "worktree" : "checkout",
    parentWorkspaceId: row.parent_workspace_id == null ? null : String(row.parent_workspace_id),
    pinned: Number(row.pinned ?? 0) === 1,
    archived: Number(row.archived ?? 0) === 1,
    archivedAt: row.archived_at == null ? null : Number(row.archived_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function listWorkspaces(userId: string, projectId?: string): WorkspaceRow[] {
  const rows = (
    projectId
      ? db
          .prepare(
            "SELECT * FROM workspaces WHERE user_id = ? AND project_id = ? ORDER BY host_id, cwd, created_at, id",
          )
          .all(userId, projectId)
      : db
          .prepare("SELECT * FROM workspaces WHERE user_id = ? ORDER BY host_id, cwd, created_at, id")
          .all(userId)
  ).map(rowToWorkspace);
  return rows as WorkspaceRow[];
}

export function workspacePathIdentityKeyForStoredWorkspace(
  userId: string,
  workspace: WorkspaceRow,
): string {
  const host = getHost(userId, workspace.hostId);
  const mapping = getPathMappingForWorkspace(userId, workspace.id);
  return workspacePathIdentityKey(
    workspace.hostId,
    workspacePathIdentityForMapping(workspace.cwd, host?.config, mapping),
  );
}

export function getWorkspace(userId: string, id: string): WorkspaceRow | null {
  const row = db
    .prepare("SELECT * FROM workspaces WHERE user_id = ? AND id = ?")
    .get(userId, id) as Record<string, unknown> | undefined;
  return row ? rowToWorkspace(row) : null;
}

function insertWorkspaceRow(input: InsertWorkspaceInput): WorkspaceRow {
  const now = Date.now();
  db.prepare(
    `INSERT INTO workspaces
      (id, user_id, project_id, host_id, cwd, branch, kind, parent_workspace_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.userId,
    input.projectId,
    input.hostId,
    input.cwd,
    input.branch,
    input.kind,
    input.parentWorkspaceId,
    now,
    now,
  );
  return { ...input, createdAt: now, updatedAt: now };
}

export function insertWorkspaceIfMissing(input: InsertWorkspaceInput): {
  workspace: WorkspaceRow;
  created: boolean;
} {
  const insert = () => {
    const host = getHost(input.userId, input.hostId);
    if (!host) throw new Error("workspace Host does not exist for this user");
    const existing = findWorkspaceByCanonicalPath(input.userId, host, input.cwd);
    if (existing) return { workspace: existing, created: false };
    return { workspace: insertWorkspaceRow(input), created: true };
  };
  return db.isTransaction ? insert() : inImmediateTransaction(insert);
}

export function insertWorkspace(input: InsertWorkspaceInput): WorkspaceRow {
  const inserted = insertWorkspaceIfMissing(input);
  if (!inserted.created) {
    throw new WorkspacePathConflictError(inserted.workspace.id);
  }
  return inserted.workspace;
}

/** Look up the single canonical Workspace row for a Host root. */
export function findWorkspaceByCanonicalPath(
  userId: string,
  host: Pick<HostRow, "id" | "config">,
  cwd: string,
): WorkspaceRow | null {
  const configuredTarget = workspacePathIdentityKey(
    host.id,
    workspacePathIdentity(cwd, host.config),
  );
  for (const workspace of listWorkspaces(userId)) {
    if (workspace.hostId !== host.id) continue;
    const mapping = getPathMappingForWorkspace(userId, workspace.id);
    const existing = workspacePathIdentityKey(
      workspace.hostId,
      workspacePathIdentityForMapping(workspace.cwd, host.config, mapping),
    );
    if (existing === configuredTarget) return workspace;
    if (mapping?.state === "verified") {
      const verifiedTarget = workspacePathIdentityKey(
        host.id,
        workspacePathIdentity(cwd, host.config, mapping),
      );
      if (existing === verifiedTarget) return workspace;
    }
  }
  return null;
}

export function updateWorkspace(
  userId: string,
  id: string,
  input: {
    projectId: string | null;
    branch: string | null;
    kind: "checkout" | "worktree";
    parentWorkspaceId: string | null;
  },
): WorkspaceRow | null {
  db.prepare(
    `UPDATE workspaces
     SET project_id = ?, branch = ?, kind = ?, parent_workspace_id = ?, updated_at = ?
     WHERE user_id = ? AND id = ?`,
  ).run(
    input.projectId,
    input.branch,
    input.kind,
    input.parentWorkspaceId,
    Date.now(),
    userId,
    id,
  );
  return getWorkspace(userId, id);
}

export function deleteWorkspace(userId: string, id: string): boolean {
  const remove = () => {
    const snapshot = workspaceReferenceSnapshot(db, userId, id);
    if (!snapshot) return false;
    if (snapshot.totalReferences > 0) {
      throw new WorkspaceReferenceError(
        "reparent_integrity",
        "durable Workspace references must be reparented before deletion",
      );
    }
    const result = db.prepare("DELETE FROM workspaces WHERE user_id = ? AND id = ?").run(userId, id);
    return Number(result.changes) === 1;
  };
  return db.isTransaction ? remove() : inImmediateTransaction(remove);
}

function rowToPathMapping(row: Record<string, unknown>): PathMappingRow {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    hostId: String(row.host_id),
    workspaceId: row.workspace_id == null ? null : String(row.workspace_id),
    localRoot: row.local_root == null ? null : String(row.local_root),
    hostRoot: row.host_root == null ? null : String(row.host_root),
    state: String(row.state) as PathMappingState,
    platform: String(row.platform) as HostPlatform,
    caseSensitivity: String(row.case_sensitivity) as HostCaseSensitivity,
    homePath: row.home_path == null ? null : String(row.home_path),
    verifiedAt: row.verified_at == null ? null : Number(row.verified_at),
    errorCode: row.error_code == null ? null : String(row.error_code) as HostPathErrorCode,
    error: row.error == null ? null : String(row.error),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function getPathMappingForWorkspace(
  userId: string,
  workspaceId: string,
): PathMappingRow | null {
  const row = db
    .prepare(
      "SELECT * FROM path_mappings WHERE user_id = ? AND workspace_id = ? ORDER BY updated_at DESC LIMIT 1",
    )
    .get(userId, workspaceId) as Record<string, unknown> | undefined;
  return row ? rowToPathMapping(row) : null;
}

/**
 * Persist the latest verification result for a Workspace. The adapter report is
 * authoritative; callers must not let browser fields overwrite it.
 */
export function savePathMapping(input: {
  userId: string;
  hostId: string;
  workspaceId: string | null;
  localRoot: string | null;
  hostRoot: string | null;
  state: PathMappingState;
  platform: HostPlatform;
  caseSensitivity: HostCaseSensitivity;
  homePath: string | null;
  verifiedAt: number | null;
  errorCode: HostPathErrorCode | null;
  error: string | null;
}): PathMappingRow {
  const now = Date.now();
  const existing =
    input.workspaceId == null ? null : getPathMappingForWorkspace(input.userId, input.workspaceId);
  const id = existing?.id ?? crypto.randomUUID();
  if (existing) {
    db.prepare(
      `UPDATE path_mappings
       SET host_id = ?, local_root = ?, host_root = ?, state = ?, platform = ?,
           case_sensitivity = ?, home_path = ?, verified_at = ?, error_code = ?, error = ?,
           updated_at = ?
       WHERE user_id = ? AND id = ?`,
    ).run(
      input.hostId,
      input.localRoot,
      input.hostRoot,
      input.state,
      input.platform,
      input.caseSensitivity,
      input.homePath,
      input.verifiedAt,
      input.errorCode,
      input.error,
      now,
      input.userId,
      id,
    );
  } else {
    db.prepare(
      `INSERT INTO path_mappings
        (id, user_id, host_id, workspace_id, local_root, host_root, state, platform,
         case_sensitivity, home_path, verified_at, error_code, error, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.userId,
      input.hostId,
      input.workspaceId,
      input.localRoot,
      input.hostRoot,
      input.state,
      input.platform,
      input.caseSensitivity,
      input.homePath,
      input.verifiedAt,
      input.errorCode,
      input.error,
      now,
      now,
    );
  }
  return {
    ...input,
    id,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
}

/** Host identity changed or verification was revoked. */
export function deletePathMappingsForHost(userId: string, hostId: string): void {
  db.prepare("DELETE FROM path_mappings WHERE user_id = ? AND host_id = ?").run(userId, hostId);
}

function rowToHost(row: Record<string, unknown>): HostRow {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    config: JSON.parse(String(row.config)) as HostConfig,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function listHosts(userId: string): HostRow[] {
  const rows = db
    .prepare("SELECT * FROM hosts WHERE user_id = ? ORDER BY created_at ASC")
    .all(userId) as Record<string, unknown>[];
  return rows.map(rowToHost);
}

export function getHost(userId: string, id: string): HostRow | null {
  const row = db.prepare("SELECT * FROM hosts WHERE user_id = ? AND id = ?").get(userId, id) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToHost(row) : null;
}

export function getHostRuntimeCapabilityEvidence(
  userId: string,
  hostId: string,
  providerId: ProviderId,
  now = Date.now(),
): ProviderRuntimeCapabilityEvidenceV1 | null {
  const row = db.prepare(
    `SELECT evidence_json FROM provider_runtime_capabilities
     WHERE user_id = ? AND host_id = ? AND provider_id = ?`,
  ).get(userId, hostId, providerId) as { evidence_json: string } | undefined;
  if (!row) return null;
  const evidence = parseProviderRuntimeCapabilityEvidence(parseJsonSafe(row.evidence_json));
  const revokedAt = db.prepare(
    `SELECT revoked_at FROM host_runtime_capability_revocations
     WHERE user_id = ? AND host_id = ?`,
  ).get(userId, hostId) as { revoked_at: number } | undefined;
  if (
    !evidence ||
    evidence.source !== "host-report" ||
    evidence.providerId !== providerId ||
    evidence.hostId !== hostId ||
    evidence.hostUpdatedAt !== getHost(userId, hostId)?.updatedAt ||
    (revokedAt && evidence.observedAt <= Number(revokedAt.revoked_at)) ||
    evidence.observedAt > now + 60_000 ||
    now - evidence.observedAt > PROVIDER_RUNTIME_CAPABILITY_EVIDENCE_MAX_AGE_MS
  ) {
    return null;
  }
  return evidence;
}

export function sameProviderRuntimeCapabilityEvidence(
  left: ProviderRuntimeCapabilityEvidenceV1,
  right: ProviderRuntimeCapabilityEvidenceV1,
): boolean {
  const names = ["start", "events", "cancel", "collect"] as const;
  return left.revision === right.revision &&
    left.providerId === right.providerId &&
    left.hostId === right.hostId &&
    left.hostUpdatedAt === right.hostUpdatedAt &&
    left.protocolVersion === right.protocolVersion &&
    left.adapterId === right.adapterId &&
    left.adapterVersion === right.adapterVersion &&
    left.inventoryRevision === right.inventoryRevision &&
    left.transport === right.transport &&
    names.every((name) =>
      left.methods[name].method === right.methods[name].method
      && left.methods[name].presence === right.methods[name].presence
      && left.methods[name].schema === right.methods[name].schema
      && left.methods[name].outcome === right.methods[name].outcome
    ) &&
    left.source === right.source &&
    left.observedAt === right.observedAt &&
    left.capabilities.start === right.capabilities.start &&
    left.capabilities.events === right.capabilities.events &&
    left.capabilities.cancel === right.capabilities.cancel &&
    left.capabilities.collect === right.capabilities.collect;
}

/** Internal adapter boundary only; there is intentionally no browser write route. */
export function saveHostRuntimeCapabilityEvidence(
  userId: string,
  evidence: ProviderRuntimeCapabilityEvidenceV1,
  now = Date.now(),
): void {
  const parsed = parseProviderRuntimeCapabilityEvidence(evidence);
  if (
    !parsed ||
    parsed.source !== "host-report" ||
    parsed.observedAt > now + 60_000 ||
    now - parsed.observedAt > PROVIDER_RUNTIME_CAPABILITY_EVIDENCE_MAX_AGE_MS
  ) {
    throw new Error("fresh host-reported runtime capability evidence is required");
  }
  inImmediateTransaction(() => {
    const host = getHost(userId, evidence.hostId);
    if (!host) throw new Error("runtime capability Host is not owned by this user");
    if (parsed.hostUpdatedAt !== host.updatedAt) {
      throw new Error("runtime capability evidence was observed against an outdated Host configuration");
    }
    const revoked = db.prepare(
      `SELECT revoked_at FROM host_runtime_capability_revocations
       WHERE user_id = ? AND host_id = ?`,
    ).get(userId, host.id) as { revoked_at: number } | undefined;
    if (revoked && parsed.observedAt <= Number(revoked.revoked_at)) {
      throw new Error("runtime capability evidence predates the last Host disconnect");
    }
    const previousRow = db.prepare(
      `SELECT evidence_json FROM provider_runtime_capabilities
       WHERE user_id = ? AND host_id = ? AND provider_id = ?`,
    ).get(userId, host.id, parsed.providerId) as { evidence_json: string } | undefined;
    if (previousRow) {
      let previous: ProviderRuntimeCapabilityEvidenceV1 | null = null;
      try {
        previous = parseProviderRuntimeCapabilityEvidence(JSON.parse(previousRow.evidence_json));
      } catch (error) {
        previous = null;
        logDbDiagnostic("host_runtime_capabilities_previous", dbDiagnosticCode(error));
      }
      if (previous?.hostUpdatedAt === parsed.hostUpdatedAt) {
        if (parsed.observedAt < previous.observedAt) {
          throw new Error("older runtime capability evidence cannot replace a newer report");
        }
        if (parsed.observedAt === previous.observedAt) {
          if (sameProviderRuntimeCapabilityEvidence(previous, parsed)) return;
          throw new Error("conflicting runtime capability evidence has the same observation time");
        }
      }
    }
    db.prepare(
      `INSERT INTO provider_runtime_capabilities
         (user_id, host_id, provider_id, evidence_json, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(user_id, host_id, provider_id)
       DO UPDATE SET evidence_json = excluded.evidence_json, updated_at = excluded.updated_at`,
    ).run(
      userId,
      evidence.hostId,
      evidence.providerId,
      JSON.stringify(evidence),
      now,
    );
  });
}

/** Disconnect revokes cached capability claims and records a monotonic fence. */
export function revokeHostRuntimeCapabilityEvidence(
  userId: string,
  hostId: string,
  now = Date.now(),
): void {
  inImmediateTransaction(() => {
    const host = db.prepare(
      "SELECT updated_at FROM hosts WHERE user_id = ? AND id = ?",
    ).get(userId, hostId) as { updated_at: number } | undefined;
    if (!host) return;
    db.prepare(
      "DELETE FROM provider_runtime_capabilities WHERE user_id = ? AND host_id = ?",
    ).run(userId, hostId);
    db.prepare(
      `INSERT INTO host_runtime_capability_revocations (user_id, host_id, revoked_at)
       VALUES (?, ?, ?)
       ON CONFLICT(user_id, host_id)
       DO UPDATE SET revoked_at = MAX(revoked_at, excluded.revoked_at)`,
    ).run(userId, hostId, Math.max(now, Number(host.updated_at)));
  });
}

export function insertHost(userId: string, id: string, config: HostConfig): HostRow {
  const now = Date.now();
  db.prepare(
    "INSERT INTO hosts (id, user_id, config, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
  ).run(id, userId, JSON.stringify(config), now, now);
  return { id, userId, config, createdAt: now, updatedAt: now };
}

/**
 * Explicit recovery path for first use: return the user's first Local Host or
 * atomically insert one default. A Local Host that still exists but was
 * disabled is re-enabled so the caller gets a usable entry instead of a silent
 * success that leaves the only Host hidden. The immediate transaction keeps
 * concurrent retries from creating a second Local Host.
 */
export function ensureDefaultLocalHost(
  userId: string,
): { host: HostRow; created: boolean; restored: boolean } {
  return inImmediateTransaction(() => {
    const rows = db
      .prepare("SELECT * FROM hosts WHERE user_id = ? ORDER BY created_at ASC")
      .all(userId) as Record<string, unknown>[];
    const existing = rows.map(rowToHost).find((host) => host.config.kind === "local");
    if (existing) {
      if (existing.config.enabled === false) {
        const config = { ...existing.config, enabled: true };
        const updatedAt = Math.max(Date.now(), existing.updatedAt + 1);
        db.prepare("UPDATE hosts SET config = ?, updated_at = ? WHERE user_id = ? AND id = ?").run(
          JSON.stringify(config),
          updatedAt,
          userId,
          existing.id,
        );
        return {
          host: { ...existing, config, updatedAt },
          created: false,
          restored: true,
        };
      }
      return { host: existing, created: false, restored: false };
    }
    const host = insertHost(userId, crypto.randomUUID(), {
      name: "Local",
      kind: "local",
      enabled: true,
    });
    return { host, created: true, restored: false };
  });
}

export function updateHost(userId: string, id: string, config: HostConfig): HostRow | null {
  const update = () => {
    const current = db.prepare(
      "SELECT updated_at FROM hosts WHERE user_id = ? AND id = ?",
    ).get(userId, id) as { updated_at: number } | undefined;
    if (!current) return null;
    const updatedAt = Math.max(Date.now(), Number(current.updated_at) + 1);
    db.prepare("UPDATE hosts SET config = ?, updated_at = ? WHERE user_id = ? AND id = ?").run(
      JSON.stringify(config),
      updatedAt,
      userId,
      id,
    );
    db.prepare(
      "DELETE FROM provider_runtime_capabilities WHERE user_id = ? AND host_id = ?",
    ).run(userId, id);
    reconcileWorkspaceIdentities(db, { userId, hostId: id });
    return getHost(userId, id);
  };
  return db.isTransaction ? update() : inImmediateTransaction(update);
}

export function deleteHost(userId: string, id: string): void {
  db.prepare("DELETE FROM hosts WHERE user_id = ? AND id = ?").run(userId, id);
  db.prepare(
    "DELETE FROM host_runtime_capability_revocations WHERE user_id = ? AND host_id = ?",
  ).run(userId, id);
}
