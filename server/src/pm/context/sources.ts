import fs from "node:fs";
import crypto from "node:crypto";
import { db } from "../../db/core.js";
import { getHost, getWorkspace, listWorkspaces } from "../../db.js";
import { verifiedWorkspaceScopes } from "../../hostPathScope.js";
import { ownedMentionSnapshots } from "../../mentions.js";
import { readLocalWorkspaceMemoryDocuments } from "../../memoryRead.js";
import { parseProjectMemory } from "../../memoryScope.js";
import { getProjectDocumentIndex } from "../documentIndexRegistry.js";
import { resolveProjectPmContext } from "../workspaceCoupling.js";
import { listArtifactVersions } from "../artifacts/store.js";
import { previewArtifact } from "../artifacts/content.js";
import { contextRef, sourceHash } from "./search.js";
import { ContextError, type ContextSource } from "./types.js";

const MAX_TOTAL_CHARS = 2_000_000;

/** A bounded ephemeral projection. No network, arbitrary history scan, or source writes. */
export function collectContextSources(userId: string, projectId: string, rebuild = false): ContextSource[] {
  const context = resolveProjectPmContext(userId, projectId);
  if (!context.localRoot || !context.definition) {
    throw new ContextError("Verified local Markdown project required", 409, "context_source_unavailable");
  }
  const index = getProjectDocumentIndex(userId, projectId);
  if (rebuild) index.recover();
  const result: ContextSource[] = [];
  let remaining = MAX_TOTAL_CHARS;
  const add = (source: ContextSource) => {
    if (remaining <= 0 || result.length >= 500) return;
    const text = source.text.slice(0, Math.min(64_000, remaining));
    remaining -= text.length;
    result.push({ ...source, text, clipped: text.length < source.text.length });
  };
  for (const entry of index.snapshot().documents) {
    if (remaining <= 0 || result.length >= 500) break;
    if (/(^|\/)(AGENTS|PROJECT_MEMORY|MEMORY)\.md$/i.test(entry.path.replaceAll("\\", "/"))) continue;
    const read = index.read(entry.path);
    if (!read) continue;
    const kind = entry.kind === "issues" ? "task" : "document";
    add({
      ref: contextRef(projectId, kind, entry.path), projectId, kind,
      scope: kind === "task" ? "task" : "project", title: entry.title,
      digest: read.digest, href: entry.path, text: read.content,
    });
  }
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pm_artifact_versions'").get()) {
    for (const version of listArtifactVersions(db, userId, projectId, { limit: 100 })) {
      if (remaining <= 0 || result.length >= 500) break;
      if (!("workspaceId" in version.source)) continue;
      const workspace = getWorkspace(userId, version.source.workspaceId);
      const host = workspace ? getHost(userId, workspace.hostId) : null;
      if (workspace?.projectId !== projectId || host?.config.kind !== "local" || host.config.enabled === false) continue;
      const scope = verifiedWorkspaceScopes(userId, host).find(entry => entry.workspaceId === workspace.id);
      if (!scope) continue;
      try {
        const identity = crypto.createHash("sha256").update(
          JSON.stringify([host.id, workspace.id, fs.realpathSync(scope.root)]),
        ).digest("hex");
        if (identity !== version.source.sourceIdentity) continue;
        const preview = previewArtifact(scope.root, version);
        if (preview.availability !== "available" || !preview.text || !version.digest) continue;
        add({
          ref: contextRef(projectId, "artifact", version.versionId), projectId,
          kind: "artifact", scope: "experience", title: version.title,
          digest: version.digest, href: version.versionRef, text: preview.text,
        });
      } catch { /* Missing or revoked sources cannot become candidates. */ }
    }
  }
  const workspaces = new Map(listWorkspaces(userId, projectId).map(workspace => [workspace.id, workspace]));
  for (const workspace of workspaces.values()) {
    if (remaining <= 0 || result.length >= 500) break;
    const host = getHost(userId, workspace.hostId);
    if (!host || host.config.kind !== "local" || host.config.enabled === false) continue;
    const scope = verifiedWorkspaceScopes(userId, host).find(value => value.workspaceId === workspace.id);
    if (!scope) continue;
    for (const read of readLocalWorkspaceMemoryDocuments(scope, ["PROJECT_MEMORY.md"])) {
      if (read.status !== "present" || read.text === null || read.truncated) continue;
      const lines = read.text.split(/\r?\n/);
      const parsed = parseProjectMemory(read.text);
      for (let position = 0; position < parsed.entries.length; position++) {
        const entry = parsed.entries[position]!;
        if (entry.status !== "active") continue;
        const start = entry.line - 1;
        let end = start + 1;
        while (end < lines.length && !/^##(?!#)\s/.test(lines[end]!)) end++;
        const text = lines.slice(start, end).join("\n");
        add({
          ref: contextRef(projectId, "memory", `${workspace.id}:${entry.id}`), projectId,
          kind: "memory", scope: "project", title: entry.title,
          digest: sourceHash(text), href: `workspace:${workspace.id}/PROJECT_MEMORY.md#L${entry.line}`, text,
        });
      }
    }
  }
  for (const citation of ownedMentionSnapshots(userId)) {
    if (remaining <= 0 || result.length >= 500) break;
    const workspace = citation.summary.workspaceId ? workspaces.get(citation.summary.workspaceId) : undefined;
    if (!workspace || workspace.hostId !== citation.source.hostId) continue;
    const host = getHost(userId, workspace.hostId);
    if (!host || host.config.enabled === false ||
        !verifiedWorkspaceScopes(userId, host).some(scope => scope.workspaceId === workspace.id)) continue;
    add({
      ref: contextRef(projectId, "conversation", citation.snapshotId), projectId,
      kind: "conversation", scope: "experience", title: citation.summary.title,
      digest: sourceHash(citation.text), href: citation.source.href, text: citation.text,
    });
  }
  return result;
}

export function contextSourceDiagnostics(sources: ContextSource[]) {
  return {
    clippedSources: sources.filter(source => source.clipped).length,
    limited: sources.length >= 500 || sources.reduce((sum, source) => sum + source.text.length, 0) >= MAX_TOTAL_CHARS,
  };
}
