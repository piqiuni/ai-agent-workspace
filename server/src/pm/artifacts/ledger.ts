import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { McpSkillsError } from "../../mcpSkills/fsFence.js";
import type { ArtifactAcceptanceEvent, ArtifactAcceptanceInput } from "./types.js";

export function artifactReference(projectId: string, artifactId: string, versionId?: string): string {
  if (!/^artifact_[A-Za-z0-9-]{1,100}$/.test(artifactId) ||
    (versionId !== undefined && !/^artifact-version_[A-Za-z0-9-]{1,100}$/.test(versionId))) {
    throw new McpSkillsError("Invalid artifact identity", 400, "validation_failed");
  }
  return `sovrel-ref:v1:${JSON.stringify(versionId
    ? [projectId, "artifact-version", artifactId, versionId]
    : [projectId, "artifact", "artifact", artifactId])}`;
}

export function requireCanonicalReference(projectId: string, reference: string): readonly string[] {
  if (typeof reference !== "string") throw new McpSkillsError("Canonical project reference required", 400, "validation_failed");
  let tuple: unknown;
  try { tuple = JSON.parse(reference.slice("sovrel-ref:v1:".length)); } catch { /* rejected below */ }
  if (!reference.startsWith("sovrel-ref:v1:") || reference.length > 2048 ||
    !Array.isArray(tuple) || tuple.length !== 4 ||
    !tuple.every(value => typeof value === "string" && value.length > 0 && value.length <= 1024) ||
    tuple[0] !== projectId || reference !== `sovrel-ref:v1:${JSON.stringify(tuple)}`) {
    throw new McpSkillsError("Canonical project reference required", 400, "validation_failed");
  }
  return tuple;
}

/** Explicitly initialized Hub metadata; never writes project documents or source files. */
export function ensureArtifactLedger(database: DatabaseSync): void {
  database.exec(`CREATE TABLE IF NOT EXISTS pm_artifact_acceptance (
    event_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, project_id TEXT NOT NULL,
    operation_id TEXT NOT NULL, request_digest TEXT NOT NULL,
    version_ref TEXT NOT NULL, event_json TEXT NOT NULL, at INTEGER NOT NULL,
    UNIQUE(user_id, project_id, operation_id)
  );
  CREATE INDEX IF NOT EXISTS pm_artifact_acceptance_project
    ON pm_artifact_acceptance(user_id, project_id, at);`);
}

export function listArtifactAcceptance(
  database: DatabaseSync, userId: string, projectId: string, versionRef?: string,
): ArtifactAcceptanceEvent[] {
  const rows = versionRef
    ? database.prepare(`SELECT event_json FROM pm_artifact_acceptance
        WHERE user_id = ? AND project_id = ? AND version_ref = ? ORDER BY rowid`)
      .all(userId, projectId, versionRef)
    : database.prepare(`SELECT event_json FROM pm_artifact_acceptance
        WHERE user_id = ? AND project_id = ? ORDER BY rowid`).all(userId, projectId);
  return (rows as Array<{ event_json: string }>).map(row => JSON.parse(row.event_json) as ArtifactAcceptanceEvent);
}

/** Acceptance projection is scoped to an exact target and version, including revocations. */
export function acceptedFor(
  events: readonly ArtifactAcceptanceEvent[], targetRef: string, versionRef: string,
): boolean {
  const relevant = events.filter(event => event.targetRef === targetRef && event.versionRef === versionRef);
  const revoked = new Set(relevant.filter(event => event.action === "revoke").map(event => event.targetAcceptEventId));
  return relevant.some(event => event.action === "accept" && !revoked.has(event.eventId));
}

export function appendArtifactAcceptance(
  database: DatabaseSync, userId: string, projectId: string, input: ArtifactAcceptanceInput,
  options: { now?: () => number; assertVersion: (artifactRef: string, versionRef: string) => void },
): ArtifactAcceptanceEvent {
  if (!userId || !input || typeof input.operationId !== "string" || !/^[A-Za-z0-9._:-]{1,160}$/.test(input.operationId) ||
    !["accept", "revoke"].includes(input.action) || !Array.isArray(input.evidence) ||
    input.evidence.length > 64 || (input.note != null && (typeof input.note !== "string" || input.note.length > 4000))) {
    throw new McpSkillsError("Invalid acceptance request", 400, "validation_failed");
  }
  const target = requireCanonicalReference(projectId, input.targetRef);
  if (!["artifact", "work-item", "phase", "milestone", "kr"].includes(target[1]!)) {
    throw new McpSkillsError("Unsupported acceptance target", 400, "validation_failed");
  }
  const artifact = requireCanonicalReference(projectId, input.artifactRef);
  const version = requireCanonicalReference(projectId, input.versionRef);
  if (input.artifactRef !== artifactReference(projectId, artifact[3]!) ||
    version[1] !== "artifact-version" || version[2] !== artifact[3] ||
    input.versionRef !== artifactReference(projectId, artifact[3]!, version[3]!)) {
    throw new McpSkillsError("Artifact version reference required", 400, "validation_failed");
  }
  if (input.action === "accept" ? input.targetAcceptEventId != null :
    typeof input.targetAcceptEventId !== "string" || !input.targetAcceptEventId) {
    throw new McpSkillsError("Revocation requires an explicit accept event", 400, "validation_failed");
  }
  for (const evidence of input.evidence) {
    if (!evidence || typeof evidence !== "object") {
      throw new McpSkillsError("Invalid evidence entry", 400, "validation_failed");
    }
    const evidenceArtifact = requireCanonicalReference(projectId, evidence.artifactRef);
    const evidenceVersion = requireCanonicalReference(projectId, evidence.versionRef);
    if (evidence.artifactRef !== artifactReference(projectId, evidenceArtifact[3]!) ||
      evidenceVersion[1] !== "artifact-version" || evidenceVersion[2] !== evidenceArtifact[3] ||
      evidence.versionRef !== artifactReference(projectId, evidenceArtifact[3]!, evidenceVersion[3]!)) {
      throw new McpSkillsError("Evidence artifact version mismatch", 400, "validation_failed");
    }
    if (evidence.digest !== null && !/^sha256:[a-f0-9]{64}$/.test(evidence.digest)) {
      throw new McpSkillsError("Invalid evidence digest", 400, "validation_failed");
    }
    if (evidence.criterionRef !== null) requireCanonicalReference(projectId, evidence.criterionRef);
  }
  const normalized = { operationId: input.operationId, targetRef: input.targetRef,
    artifactRef: input.artifactRef, versionRef: input.versionRef, action: input.action,
    targetAcceptEventId: input.targetAcceptEventId ?? null,
    evidence: input.evidence.map(({ artifactRef, versionRef, digest, criterionRef }) =>
      ({ artifactRef, versionRef, digest, criterionRef })), note: input.note ?? null };
  const digest = crypto.createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
  const ownTransaction = !database.isTransaction;
  if (ownTransaction) database.exec("BEGIN IMMEDIATE");
  try {
    const prior = database.prepare(`SELECT request_digest, event_json FROM pm_artifact_acceptance
      WHERE user_id = ? AND project_id = ? AND operation_id = ?`)
      .get(userId, projectId, input.operationId) as { request_digest: string; event_json: string } | undefined;
    if (prior) {
      if (prior.request_digest !== digest) throw new McpSkillsError("Operation request changed", 409, "idempotency_conflict");
      if (ownTransaction) database.exec("COMMIT");
      return JSON.parse(prior.event_json) as ArtifactAcceptanceEvent;
    }
    options.assertVersion(input.artifactRef, input.versionRef);
    for (const evidence of input.evidence) options.assertVersion(evidence.artifactRef, evidence.versionRef);
    const events = listArtifactAcceptance(database, userId, projectId, input.versionRef);
    if (input.action === "revoke") {
      const original = events.find(event => event.eventId === input.targetAcceptEventId);
      if (!original || original.action !== "accept" || original.targetRef !== input.targetRef ||
        original.artifactRef !== input.artifactRef) {
        throw new McpSkillsError("Accept event does not match this target and version", 409, "acceptance_conflict");
      }
      if (events.some(event => event.action === "revoke" && event.targetAcceptEventId === original.eventId)) {
        throw new McpSkillsError("Accept event was already revoked", 409, "acceptance_conflict");
      }
    }
    const at = (options.now ?? Date.now)();
    if (!Number.isSafeInteger(at) || at < 0 || events.some(event => event.at > at)) {
      throw new McpSkillsError("Acceptance clock moved backwards", 409, "acceptance_clock_conflict");
    }
    const event = { ...normalized, schemaVersion: 1, eventId: `acceptance_${crypto.randomUUID()}`,
      projectId, actor: { kind: "human", userId }, at } as ArtifactAcceptanceEvent;
    database.prepare(`INSERT INTO pm_artifact_acceptance
      (event_id, user_id, project_id, operation_id, request_digest, version_ref, event_json, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(event.eventId, userId, projectId, input.operationId,
        digest, input.versionRef, JSON.stringify(event), at);
    if (ownTransaction) database.exec("COMMIT");
    return event;
  } catch (error) {
    if (ownTransaction && database.isTransaction) database.exec("ROLLBACK");
    throw error;
  }
}
