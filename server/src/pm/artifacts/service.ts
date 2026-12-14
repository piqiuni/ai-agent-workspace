import crypto from "node:crypto";
import fs from "node:fs";
import { db } from "../../db/core.js";
import { getProject } from "../../db/projects.js";
import { getHost, getWorkspace } from "../../db/hosts.js";
import { getPmRun } from "../../db/pmRuns.js";
import { verifiedWorkspaceScopes } from "../../hostPathScope.js";
import { McpSkillsError } from "../../mcpSkills/fsFence.js";
import { createAdapterForContext, resolveProjectPmContext } from "../workspaceCoupling.js";
import { workItemIdentity } from "../runHistory.js";
import { inspectArtifactFile, previewArtifact } from "./content.js";
import { acceptedFor, appendArtifactAcceptance, ensureArtifactLedger,
  listArtifactAcceptance, requireCanonicalReference } from "./ledger.js";
import { artifactOperation, ensureArtifactIndex, getArtifactVersion,
  insertArtifactVersion, listArtifactVersions } from "./store.js";
import type { ArtifactAcceptanceInput, ArtifactKind, ArtifactVersion } from "./types.js";
import { normalizeRegistration } from "./requests.js";

const KINDS: ArtifactKind[] = ["file", "diff", "report", "media", "external"];
export interface RegisterArtifactInput {
  operationId: string;
  artifactId?: string;
  title: string;
  kind: ArtifactKind;
  source: { workspaceId: string; relativePath: string } | { externalUrl: string };
  workItemRef?: string;
  runId?: string;
}

function authorize(userId: string, projectId: string): void {
  if (!getProject(userId, projectId)) throw new McpSkillsError("Project not found", 404, "not_found");
  ensureArtifactIndex(db);
  ensureArtifactLedger(db);
}

function workspaceSource(userId: string, projectId: string, workspaceId: string) {
  const workspace = getWorkspace(userId, workspaceId);
  const host = workspace ? getHost(userId, workspace.hostId) : null;
  const scope = host?.config.kind === "local" && host.config.enabled !== false
    ? verifiedWorkspaceScopes(userId, host).find(entry => entry.workspaceId === workspaceId) : null;
  if (!workspace || workspace.projectId !== projectId || !scope) {
    throw new McpSkillsError("Verified project workspace required", 409, "artifact_source_unavailable");
  }
  const root = fs.realpathSync(scope.root);
  const sourceIdentity = crypto.createHash("sha256").update(JSON.stringify([host!.id, workspaceId, root])).digest("hex");
  return { root: scope.root, sourceIdentity };
}

async function validateTask(userId: string, projectId: string, canonicalRef: string): Promise<void> {
  const tuple = requireCanonicalReference(projectId, canonicalRef);
  if (tuple[1] !== "work-item" || workItemIdentity(userId, projectId, tuple[3]!).canonicalRef !== canonicalRef) {
    throw new McpSkillsError("Active tracker task reference required", 409, "artifact_task_unavailable");
  }
  const context = resolveProjectPmContext(userId, projectId);
  if (!await createAdapterForContext(context).getItem(tuple[3]!)) {
    throw new McpSkillsError("Task not found", 404, "not_found");
  }
}

export async function registerArtifact(userId: string, projectId: string, input: RegisterArtifactInput) {
  authorize(userId, projectId);
  if (!input || typeof input.operationId !== "string" || !/^[A-Za-z0-9._:-]{1,160}$/.test(input.operationId) ||
    typeof input.title !== "string" || !input.title.trim() || input.title.length > 500 ||
    !KINDS.includes(input.kind) || !input.source || typeof input.source !== "object") {
    throw new McpSkillsError("Invalid artifact request", 400, "validation_failed");
  }
  // Normalize known fields only; actor, session provenance and clock are never trusted input.
  const request = normalizeRegistration(input);
  const prior = artifactOperation(db, userId, projectId, input.operationId, request);
  if (prior) return prior;
  let workItemRef = input.workItemRef ?? null;
  let session: ArtifactVersion["session"] = null;
  if (input.runId) {
    const run = getPmRun(userId, projectId, input.runId);
    if (!run || !run.canonicalRef || (workItemRef && workItemRef !== run.canonicalRef)) {
      throw new McpSkillsError("Stored project Run with matching task required", 409, "artifact_run_unavailable");
    }
    workItemRef = run.canonicalRef;
    if (run.hostId && run.provider && run.sessionId) {
      session = { hostId: run.hostId, provider: run.provider, sessionId: run.sessionId };
    }
  }
  if (workItemRef) await validateTask(userId, projectId, workItemRef);
  let source: ArtifactVersion["source"];
  let bytes: number | null = null;
  let digest: string | null = null;
  if ("externalUrl" in input.source) {
    if (input.kind !== "external" || typeof input.source.externalUrl !== "string" || input.source.externalUrl.length > 2048) {
      throw new McpSkillsError("External artifact URL required", 400, "validation_failed");
    }
    let url: URL;
    try { url = new URL(input.source.externalUrl); }
    catch { throw new McpSkillsError("Invalid external URL", 400, "validation_failed"); }
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) {
      throw new McpSkillsError("Credential-free HTTP URL required", 400, "validation_failed");
    }
    source = { externalUrl: url.href };
  } else {
    if (input.kind === "external" || typeof input.source.workspaceId !== "string" ||
      typeof input.source.relativePath !== "string") {
      throw new McpSkillsError("Local artifact source required", 400, "validation_failed");
    }
    const controlled = workspaceSource(userId, projectId, input.source.workspaceId);
    const inspected = inspectArtifactFile(controlled.root, input.source.relativePath);
    bytes = inspected.bytes; digest = inspected.digest;
    source = { workspaceId: input.source.workspaceId, relativePath: input.source.relativePath,
      sourceIdentity: controlled.sourceIdentity };
  }
  return insertArtifactVersion(db, userId, projectId, input.operationId, request, {
    title: input.title.trim(), kind: input.kind, createdAt: Date.now(), workItemRef,
    runId: input.runId ?? null, session, source, bytes, digest, mediaType: null,
  }, input.artifactId);
}

export function listProjectArtifacts(userId: string, projectId: string,
  filter: Parameters<typeof listArtifactVersions>[3] = {}) {
  authorize(userId, projectId);
  const events = listArtifactAcceptance(db, userId, projectId);
  return { versions: listArtifactVersions(db, userId, projectId, filter).map(version => ({
    ...version, accepted: acceptedFor(events, version.canonicalRef, version.versionRef),
    acceptanceEvents: events.filter(event => event.versionRef === version.versionRef),
  })) };
}

export function artifactReceipt(userId: string, projectId: string, kind: string, operationId: string) {
  if (!getProject(userId, projectId)) throw new McpSkillsError("Project not found", 404, "not_found");
  if (!["register", "acceptance"].includes(kind) || !/^[A-Za-z0-9._:-]{1,160}$/.test(operationId)) {
    throw new McpSkillsError("Invalid operation", 400, "validation_failed");
  }
  const table = kind === "register" ? "pm_artifact_versions" : "pm_artifact_acceptance";
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) return null;
  const column = kind === "register" ? "snapshot_json" : "event_json";
  const row = db.prepare(`SELECT request_digest, ${column} AS receipt FROM ${table}
    WHERE user_id=? AND project_id=? AND operation_id=?`).get(userId, projectId, operationId) as
    { request_digest: string; receipt: string } | undefined;
  return row ? { kind, requestDigest: row.request_digest, receipt: JSON.parse(row.receipt) } : null;
}

export function artifactPreview(userId: string, projectId: string, versionId: string) {
  authorize(userId, projectId);
  const version = getArtifactVersion(db, userId, projectId, versionId);
  if (!version) throw new McpSkillsError("Artifact version not found", 404, "not_found");
  if ("externalUrl" in version.source) return { availability: "unverified", mode: "metadata", text: null, bytes: null };
  try {
    const source = workspaceSource(userId, projectId, version.source.workspaceId);
    if (source.sourceIdentity !== version.source.sourceIdentity) {
      return { availability: "unverified", mode: "metadata", text: null, bytes: version.bytes };
    }
    return previewArtifact(source.root, version);
  } catch {
    return { availability: "unverified", mode: "metadata", text: null, bytes: version.bytes };
  }
}

export async function recordArtifactAcceptance(userId: string, projectId: string, input: ArtifactAcceptanceInput) {
  authorize(userId, projectId);
  if (!input || !Array.isArray(input.evidence)) throw new McpSkillsError("Evidence required", 400, "validation_failed");
  if (listArtifactAcceptance(db, userId, projectId).some(event => event.operationId === input.operationId)) {
    return appendArtifactAcceptance(db, userId, projectId, input, { assertVersion: () => {} });
  }
  const target = requireCanonicalReference(projectId, input.targetRef);
  if (input.action === "accept") {
    if (!input.evidence.length) throw new McpSkillsError("Acceptance evidence required", 400, "validation_failed");
    if (target[1] === "work-item") await validateTask(userId, projectId, input.targetRef);
    else if (input.targetRef !== input.artifactRef) {
      throw new McpSkillsError("Artifact or task acceptance target required", 400, "validation_failed");
    }
  }
  const assertVersion = (artifactRef: string, versionRef: string) => {
    const tuple = requireCanonicalReference(projectId, versionRef);
    const version = getArtifactVersion(db, userId, projectId, tuple[3]!);
    if (!version || version.canonicalRef !== artifactRef || version.versionRef !== versionRef) {
      throw new McpSkillsError("Artifact version not found", 404, "not_found");
    }
    for (const evidence of input.evidence.filter(entry => entry?.versionRef === versionRef)) {
      if (evidence.digest !== version.digest) throw new McpSkillsError("Evidence digest mismatch", 409, "artifact_changed");
    }
    if (input.action === "accept" && "workspaceId" in version.source &&
      artifactPreview(userId, projectId, version.versionId).availability !== "available") {
      throw new McpSkillsError("Artifact source changed or is unavailable for review", 409, "artifact_changed");
    }
    return version;
  };
  return appendArtifactAcceptance(db, userId, projectId, input, { assertVersion });
}
