import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getHost, getPathMappingForWorkspace, getProject, listWorkspaces } from "../db.js";
import {
  archiveProject,
  getOrDefaultProjectPmConfig,
  getProjectArchiveMetadata,
  getProjectDefinitionWorkspaceId,
  restoreProject,
  setProjectDefinitionWorkspace,
} from "../db/pmBindings.js";
import { assertFencedPath } from "../mcpSkills/fsFence.js";
import {
  assertProjectDefinitionReadable,
  projectDefinitionDigest,
  readProjectDefinitionSource,
  type ProjectDefinitionSourceSnapshot,
} from "./projectDefinitionConfig.js";
import {
  ProjectDefinitionError,
  type ProjectArchiveMetadata,
  type ProjectArchiveMutationResult,
  type ProjectDefinitionCandidate,
  type ProjectDefinitionReadModel,
  type ProjectDefinitionSelection,
  type ProjectDefinitionSourceConfirmResult,
  type ProjectDefinitionSourcePreview,
} from "./projectDefinitionTypes.js";

interface DefinitionCacheEntry {
  model: ProjectDefinitionReadModel;
}

interface WorkspaceAvailability {
  available: boolean;
  root: string | null;
  reason: string | null;
}

const definitionCache = new Map<string, DefinitionCacheEntry>();
const PROJECT_ARCHIVE_RETAINED = [
  "projectId",
  "markdown-documents",
  "github-references",
  "workspace-and-task-bindings",
  "run-history-references",
  "artifact-references",
  "worktrees",
  "transcripts",
] as const;

export function getProjectDefinitionSelection(
  userId: string,
  projectId: string,
): ProjectDefinitionSelection {
  const project = requireProject(userId, projectId);
  const pmConfig = getOrDefaultProjectPmConfig(userId, projectId);
  const skipSelection = pmConfig.mode === "github" || pmConfig.syncGitHubBoard === true;
  let bindingWorkspaceId = getProjectDefinitionWorkspaceId(userId, projectId);
  const candidates = listProjectDefinitionCandidates(userId, project);
  let selected: ProjectDefinitionReadModel | null = null;
  let autoBindFailed = false;

  const availableCheckouts =
    candidates.length > 1
      ? candidates.filter((candidate) => candidate.available && candidate.kind === "checkout")
      : [];
  const autoCandidate =
    candidates.length === 1 && candidates[0]!.available
      ? candidates[0]!
      : availableCheckouts.length === 1
        ? availableCheckouts[0]!
        : null;

  if (!bindingWorkspaceId && !skipSelection && autoCandidate) {
    try {
      const bound = setProjectDefinitionWorkspace(userId, projectId, autoCandidate.workspaceId);
      bindingWorkspaceId = bound.workspaceId;
      selected = readBoundProjectDefinition(userId, projectId, true).model;
    } catch (error) {
      if (error instanceof ProjectDefinitionError) {
        autoBindFailed = true;
      } else {
        throw error;
      }
    }
  } else if (bindingWorkspaceId) {
    try {
      selected = readBoundProjectDefinition(userId, projectId, true).model;
    } catch (error) {
      if (!skipSelection) throw error;
    }
  }

  return {
    revision: "project-definition-selection-v1",
    projectId,
    hubProjectId: project.id,
    bindingWorkspaceId,
    candidates,
    selected,
    requiresWorkspaceSelection: skipSelection ? false : bindingWorkspaceId === null || autoBindFailed,
    archive: getProjectArchiveMetadata(userId, projectId),
  };
}

export function getProjectDefinitionForResolution(
  userId: string,
  projectId: string,
): ProjectDefinitionReadModel {
  const bindingWorkspaceId = getProjectDefinitionWorkspaceId(userId, projectId);
  if (!bindingWorkspaceId) {
    const project = requireProject(userId, projectId);
    const candidates = listProjectDefinitionCandidates(userId, project);
    throw new ProjectDefinitionError(
      "An explicit definitionWorkspaceId is required before resolving Markdown project files",
      409,
      "config_source_ambiguous",
      {
        requiresWorkspaceSelection: true,
        candidateCount: candidates.length,
        candidates: candidates.map((candidate) => ({
          workspaceId: candidate.workspaceId,
          hostId: candidate.hostId,
          source: candidate.source,
          available: candidate.available,
        })),
      },
    );
  }
  return readBoundProjectDefinition(userId, projectId, false).model;
}

export function previewProjectDefinitionSource(
  userId: string,
  projectId: string,
  workspaceId: string,
  operationId: string,
): ProjectDefinitionSourcePreview {
  const project = requireProject(userId, projectId);
  const workspace = requireProjectWorkspace(userId, projectId, workspaceId);
  const availability = workspaceAvailability(userId, projectId, workspace.id);
  const currentWorkspaceId = getProjectDefinitionWorkspaceId(userId, projectId);
  let snapshot: ProjectDefinitionSourceSnapshot | null = null;
  if (availability.available && availability.root) {
    snapshot = readProjectDefinitionSource(availability.root, project);
  }
  const conflicts = snapshot?.conflicts ?? [];
  const diagnostics = snapshot?.diagnostics ?? [
    {
      code: "unknown_yaml_key",
      field: "availability",
      message: availability.reason ?? "definition source is not currently readable",
    },
  ];
  const digest = projectDefinitionDigest({
    revision: "project-definition-source-preview-v1",
    projectId,
    workspaceId: workspace.id,
    hostId: workspace.hostId,
    source: snapshot?.source ?? "unknown",
    currentWorkspaceId,
    conflicts,
    diagnostics,
  });
  return {
    revision: "project-definition-source-preview-v1",
    operationId,
    projectId,
    previewDigest: digest,
    target: {
      projectId,
      workspaceId: workspace.id,
      hostId: workspace.hostId,
    },
    binding: {
      currentWorkspaceId,
      nextWorkspaceId: workspace.id,
      changed: currentWorkspaceId !== workspace.id,
    },
    source: snapshot?.source ?? "unknown",
    conflicts,
    diagnostics,
  };
}

export function confirmProjectDefinitionSource(
  userId: string,
  projectId: string,
  workspaceId: string,
  previewDigest: string,
  operationId: string,
): ProjectDefinitionSourceConfirmResult {
  const preview = previewProjectDefinitionSource(userId, projectId, workspaceId, operationId);
  if (!previewDigest || previewDigest !== preview.previewDigest) {
    throw new ProjectDefinitionError(
      "The source-selection preview is stale; preview again before confirming",
      409,
      "revision_conflict",
      {
        expectedDigest: previewDigest || null,
        currentDigest: preview.previewDigest,
      },
    );
  }
  const workspace = requireProjectWorkspace(userId, projectId, workspaceId);
  const availability = workspaceAvailability(userId, projectId, workspace.id);
  if (!availability.available) {
    throw new ProjectDefinitionError(
      "The selected definition Host is offline",
      503,
      "host_offline",
      {
        workspaceId: workspace.id,
        hostId: workspace.hostId,
        reason: availability.reason,
      },
    );
  }
  const binding = setProjectDefinitionWorkspace(userId, projectId, workspace.id);
  return {
    revision: "project-definition-source-confirm-v1",
    operationId,
    projectId,
    workspaceId: binding.workspaceId,
    changed: binding.changed,
  };
}

export function getProjectArchive(
  userId: string,
  projectId: string,
): ProjectArchiveMetadata {
  requireProject(userId, projectId);
  return getProjectArchiveMetadata(userId, projectId);
}

export function archiveProjectDefinition(
  userId: string,
  projectId: string,
  reason: string | null,
  operationId: string,
): ProjectArchiveMutationResult {
  requireProject(userId, projectId);
  if (reason && (reason.length > 500 || /[\u0000-\u001f\u007f]/.test(reason))) {
    throw new ProjectDefinitionError("archive reason is invalid", 400, "validation_failed", {
      field: "reason",
    });
  }
  const result = archiveProject(userId, projectId, reason);
  return {
    revision: "project-archive-v1",
    operationId,
    archive: result.archive,
    changed: result.changed,
    retained: PROJECT_ARCHIVE_RETAINED,
  };
}

export function restoreProjectDefinition(
  userId: string,
  projectId: string,
  operationId: string,
): ProjectArchiveMutationResult {
  requireProject(userId, projectId);
  const result = restoreProject(userId, projectId);
  return {
    revision: "project-archive-v1",
    operationId,
    archive: result.archive,
    changed: result.changed,
    retained: PROJECT_ARCHIVE_RETAINED,
  };
}

export function projectHardDeleteContract(): {
  status: number;
  code: string;
  message: string;
  details: Record<string, unknown>;
} {
  return {
    status: 409,
    code: "hard_delete_policy_required",
    message: "Hard delete is not implemented; archive preserves the Project association",
    details: {
      implemented: false,
      allowedPolicies: ["retain", "purge"],
      retainedUntilExplicitPolicy: PROJECT_ARCHIVE_RETAINED,
      deletesExternalData: false,
    },
  };
}

export function normalizeProjectOperationId(
  headerValue: string | undefined,
  body: Record<string, unknown>,
): string {
  const candidate =
    typeof headerValue === "string" && headerValue.trim()
      ? headerValue.trim()
      : typeof body.operationId === "string"
        ? body.operationId.trim()
        : "";
  if (candidate && /^[A-Za-z0-9._:-]{1,200}$/.test(candidate)) return candidate;
  return `pm-op-${cryptoRandomId()}`;
}

export function clearProjectDefinitionCache(): void {
  definitionCache.clear();
}

function readBoundProjectDefinition(
  userId: string,
  projectId: string,
  allowStale: boolean,
): { model: ProjectDefinitionReadModel } {
  const project = requireProject(userId, projectId);
  const workspaceId = getProjectDefinitionWorkspaceId(userId, projectId);
  if (!workspaceId) {
    throw new ProjectDefinitionError(
      "definitionWorkspaceId is not bound",
      409,
      "config_source_ambiguous",
      { projectId, requiresWorkspaceSelection: true },
    );
  }
  const workspace = requireProjectWorkspace(userId, projectId, workspaceId);
  const availability = workspaceAvailability(userId, projectId, workspace.id);
  const cacheKey = definitionCacheKey(userId, projectId, workspace.id, workspace.hostId);
  if (!availability.available || !availability.root) {
    if (allowStale) {
      const cached = definitionCache.get(cacheKey);
      if (cached) {
        return {
          model: {
            ...cached.model,
            freshness: "stale",
          },
        };
      }
    }
    throw new ProjectDefinitionError(
      "The bound definition Host is offline and no cached projection is available",
      503,
      "host_offline",
      {
        workspaceId: workspace.id,
        hostId: workspace.hostId,
        reason: availability.reason,
      },
    );
  }

  const snapshot = assertProjectDefinitionReadable(
    readProjectDefinitionSource(availability.root, project),
  );
  const sampledAt = Date.now();
  const model: ProjectDefinitionReadModel = {
    revision: "project-definition-read-v1",
    source: snapshot.source,
    freshness: "fresh",
    sampledAt,
    workspaceId: workspace.id,
    hostId: workspace.hostId,
    identity: snapshot.identity,
    definition: snapshot.definition,
    diagnostics: snapshot.diagnostics,
  };
  definitionCache.set(cacheKey, { model });
  return { model };
}

function listProjectDefinitionCandidates(
  userId: string,
  project: { id: string; name: string },
): ProjectDefinitionCandidate[] {
  return listWorkspaces(userId, project.id).map((workspace) => {
    const availability = workspaceAvailability(userId, project.id, workspace.id);
    let snapshot: ProjectDefinitionSourceSnapshot | null = null;
    let diagnostics: ProjectDefinitionCandidate["diagnostics"] = [];
    if (availability.available && availability.root) {
      try {
        snapshot = readProjectDefinitionSource(availability.root, project);
        diagnostics = snapshot.diagnostics;
      } catch (error) {
        diagnostics = [
          {
            code: "unknown_yaml_key",
            field: "source",
            message:
              error instanceof ProjectDefinitionError ? error.code : "source_unreadable",
          },
        ];
      }
    }
    return {
      workspaceId: workspace.id,
      hostId: workspace.hostId,
      kind: workspace.kind,
      branch: workspace.branch,
      label: path.basename(workspace.cwd.replace(/\\/g, "/")) || workspace.id,
      source: snapshot?.source ?? "unknown",
      available: availability.available,
      freshness: snapshot ? "fresh" : "unknown",
      sampledAt: snapshot ? Date.now() : null,
      hasProjectYaml: snapshot?.files.some((file) => file.path === ".sovrel/project.yaml") ?? false,
      hasLegacyPmJson: snapshot?.files.some((file) => file.path === ".sovrel/pm.json") ?? false,
      conflictCodes: snapshot?.conflicts.map((conflict) => conflict.code) ?? [],
      diagnostics,
    };
  });
}

function workspaceAvailability(
  userId: string,
  projectId: string,
  workspaceId: string,
): WorkspaceAvailability {
  const workspace = requireProjectWorkspace(userId, projectId, workspaceId);
  const host = getHost(userId, workspace.hostId);
  if (!host || host.config.enabled === false) {
    return { available: false, root: null, reason: "host_offline" };
  }
  if (host.config.kind !== "local") {
    return {
      available: false,
      root: null,
      reason: "verified local file access is not available for this Host kind",
    };
  }
  const mapping = getPathMappingForWorkspace(userId, workspace.id);
  if (!mapping || mapping.state !== "verified" || !mapping.hostRoot) {
    return { available: false, root: null, reason: "workspace_path_unverified" };
  }
  const root = path.resolve(mapping.hostRoot);
  try {
    assertFencedPath(root, root);
    const stat = fs.lstatSync(root);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      return { available: false, root: null, reason: "workspace_root_unavailable" };
    }
    return { available: true, root, reason: null };
  } catch {
    return { available: false, root: null, reason: "workspace_root_unavailable" };
  }
}

function requireProject(userId: string, projectId: string): { id: string; name: string } {
  const project = getProject(userId, projectId);
  if (!project) {
    throw new ProjectDefinitionError("Project not found", 404, "project_not_found", {
      projectId,
    });
  }
  return project;
}

function requireProjectWorkspace(
  userId: string,
  projectId: string,
  workspaceId: string,
): { id: string; hostId: string; cwd: string; branch: string | null; kind: "checkout" | "worktree" } {
  const normalized = String(workspaceId ?? "").trim();
  if (!normalized) {
    throw new ProjectDefinitionError("workspaceId is required", 400, "validation_failed", {
      field: "workspaceId",
    });
  }
  const workspace = listWorkspaces(userId, projectId).find((entry) => entry.id === normalized);
  if (!workspace) {
    throw new ProjectDefinitionError(
      "Workspace does not belong to this Project",
      404,
      "project_not_found",
      { projectId, workspaceId: normalized },
    );
  }
  return workspace;
}

function definitionCacheKey(
  userId: string,
  projectId: string,
  workspaceId: string,
  hostId: string,
): string {
  return `${userId}\u0000${projectId}\u0000${workspaceId}\u0000${hostId}`;
}

function cryptoRandomId(): string {
  return crypto.randomUUID();
}
