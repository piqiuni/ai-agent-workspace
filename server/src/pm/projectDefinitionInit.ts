import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { getHost, getPathMappingForWorkspace, getProject, listWorkspaces } from "../db.js";
import { getProjectDefinitionWorkspaceId } from "../db/pmBindings.js";
import {
  assertFencedPath,
  McpSkillsError,
  readBoundedFile,
} from "../mcpSkills/fsFence.js";
import {
  assertProjectDefinitionReadable,
  projectDefinitionDigest,
  projectFileDigest,
  readProjectDefinitionSource,
} from "./projectDefinitionConfig.js";
import {
  ProjectDefinitionError,
  type ProjectDefinitionSource,
  type ProjectDefinitionV2,
  type ProjectInitializationConfirmResult,
  type ProjectInitializationFilePlan,
  type ProjectInitializationFileResult,
  type ProjectInitializationInput,
  type ProjectInitializationPreview,
  type ProjectInitializationReference,
} from "./projectDefinitionTypes.js";
import {
  defaultDocumentPaths,
  serializeProjectYaml,
  validateInitializationInput,
} from "./projectDefinitionYaml.js";

const MAX_INIT_BYTES = 512 * 1024;
const PROJECT_DEFINITION_PATH = ".sovrel/project.yaml";
const INITIALIZATION_REFERENCES: ProjectInitializationReference[] = [
  {
    path: "AGENTS.md",
    purpose: "workspace-instructions",
    owner: "#251",
    createdByThisOperation: false,
  },
  {
    path: "CHANGELOG.md",
    purpose: "change-history",
    owner: "#251",
    createdByThisOperation: false,
  },
];

interface InitializationContext {
  root: string;
  workspaceId: string;
  hostId: string;
  source: ProjectDefinitionSource;
  currentDefinition: ProjectDefinitionV2;
  definitionFiles: Array<{ path: string; digest: string; bytes: number }>;
}

export function previewProjectInitialization(
  userId: string,
  projectId: string,
  input: ProjectInitializationInput,
  operationId: string,
): ProjectInitializationPreview {
  const context = initializationContext(userId, projectId);
  const targetDefinition = buildTargetDefinition(context, input);
  const projectMarkdown = renderProjectMarkdown(targetDefinition);
  const projectYaml = serializeProjectYaml(targetDefinition);
  const plans = [
    planFile(context, PROJECT_DEFINITION_PATH, projectYaml),
    planFile(context, targetDefinition.documentPaths.project, projectMarkdown),
  ];

  if (context.source === "legacy-pm-v1") {
    const legacyRoadmap = context.currentDefinition.documentPaths.roadmap;
    const legacyIssues = context.currentDefinition.documentPaths.issues;
    const requestedRoadmap = input.documentPaths?.roadmap;
    const requestedIssues = input.documentPaths?.issues;
    if (requestedRoadmap !== undefined && requestedRoadmap !== legacyRoadmap) {
      replaceWithConfigConflict(
        plans,
        PROJECT_DEFINITION_PATH,
        "documentPaths.roadmap",
        requestedRoadmap,
        legacyRoadmap,
      );
    }
    if (requestedIssues !== undefined && requestedIssues !== legacyIssues) {
      replaceWithConfigConflict(
        plans,
        PROJECT_DEFINITION_PATH,
        "documentPaths.issues",
        requestedIssues,
        legacyIssues,
      );
    }
  }

  const conflicts = plans.filter((plan) => plan.action === "conflict");
  const previewDigest = projectDefinitionDigest({
    revision: "project-initialization-preview-v1",
    projectId,
    workspaceId: context.workspaceId,
    hostId: context.hostId,
    source: context.source,
    definition: targetDefinition,
    files: plans.map((plan) => ({
      path: plan.path,
      action: plan.action,
      digest: plan.digest,
      code: plan.code,
    })),
  });

  return {
    revision: "project-initialization-preview-v1",
    operationId,
    projectId,
    workspaceId: context.workspaceId,
    hostId: context.hostId,
    previewDigest,
    source: context.source,
    target: {
      projectId,
      workspaceId: context.workspaceId,
      hostId: context.hostId,
      rootKind: "verified-workspace",
    },
    mappedDefinition: targetDefinition,
    files: plans,
    conflicts,
    references: INITIALIZATION_REFERENCES,
    changed: plans.some((plan) => plan.action === "would_create"),
  };
}

export function confirmProjectInitialization(
  userId: string,
  projectId: string,
  input: ProjectInitializationInput,
  previewDigest: string,
  operationId: string,
): ProjectInitializationConfirmResult {
  const preview = previewProjectInitialization(userId, projectId, input, operationId);
  if (!previewDigest || previewDigest !== preview.previewDigest) {
    throw new ProjectDefinitionError(
      "The initialization preview is stale; preview again before confirming",
      409,
      "revision_conflict",
      {
        expectedDigest: previewDigest || null,
        currentDigest: preview.previewDigest,
      },
    );
  }
  if (preview.conflicts.length > 0) {
    throw new ProjectDefinitionError(
      "Project initialization cannot safely write one or more target files",
      409,
      "config_source_conflict",
      {
        conflicts: preview.conflicts.map((conflict) => ({
          path: conflict.path,
          code: conflict.code,
          message: conflict.message,
        })),
      },
    );
  }

  const context = initializationContext(userId, projectId);
  const files: ProjectInitializationFileResult[] = [];
  let partial = false;
  for (const plan of preview.files) {
    if (plan.action === "skipped_exists") {
      files.push({
        path: plan.path,
        action: "skipped_exists",
        bytes: plan.bytes,
        code: null,
        message: "Existing user file preserved",
      });
      continue;
    }
    if (plan.action !== "would_create" || plan.content === null) {
      files.push({
        path: plan.path,
        action: "failed",
        bytes: null,
        code: plan.code ?? "validation_failed",
        message: plan.message ?? "file was not part of the write plan",
      });
      partial = true;
      continue;
    }

    const absPath = path.resolve(context.root, plan.path);
    try {
      assertFencedPath(context.root, absPath);
      if (fs.existsSync(absPath)) {
        files.push({
          path: plan.path,
          action: "skipped_exists",
          bytes: fileSize(absPath),
          code: null,
          message: "A file appeared after preview and was preserved",
        });
        continue;
      }
      createFileWithoutReplacement(context.root, absPath, plan.content);
      files.push({
        path: plan.path,
        action: "created",
        bytes: Buffer.byteLength(plan.content, "utf8"),
        code: null,
        message: null,
      });
    } catch (error) {
      partial = true;
      const code = classifyWriteError(error, context.root, absPath);
      files.push({
        path: plan.path,
        action: "failed",
        bytes: null,
        code,
        message: code === "path_forbidden" ? "target path is not writable" : "write failed",
      });
    }
  }

  const result: ProjectInitializationConfirmResult = {
    revision: "project-initialization-confirm-v1",
    operationId,
    projectId,
    workspaceId: preview.workspaceId,
    changed: files.some((file) => file.action === "created"),
    partial,
    files,
    references: INITIALIZATION_REFERENCES,
  };
  if (partial) {
    throw new ProjectDefinitionError(
      "Project initialization partially completed; created files were preserved",
      500,
      "project_init_partial_failure",
      {
        result,
        recovery:
          "Fix the failed target or its parent directory, then preview and confirm again. Existing files are never overwritten.",
      },
    );
  }
  return result;
}

function initializationContext(userId: string, projectId: string): InitializationContext {
  const project = getProject(userId, projectId);
  if (!project) {
    throw new ProjectDefinitionError("Project not found", 404, "project_not_found", {
      projectId,
    });
  }
  const workspaceId = getProjectDefinitionWorkspaceId(userId, projectId);
  if (!workspaceId) {
    throw new ProjectDefinitionError(
      "An explicit definitionWorkspaceId is required before initializing project files",
      409,
      "config_source_ambiguous",
      { projectId, requiresWorkspaceSelection: true },
    );
  }
  const workspace = listWorkspaces(userId, projectId).find((entry) => entry.id === workspaceId);
  if (!workspace) {
    throw new ProjectDefinitionError(
      "The bound definition Workspace no longer belongs to this Project",
      409,
      "config_source_ambiguous",
      { projectId, workspaceId },
    );
  }
  const host = getHost(userId, workspace.hostId);
  if (!host || host.config.enabled === false) {
    throw new ProjectDefinitionError(
      "The bound definition Host is offline",
      503,
      "host_offline",
      { workspaceId, hostId: workspace.hostId },
    );
  }
  if (host.config.kind !== "local") {
    throw new ProjectDefinitionError(
      "Project initialization currently requires verified local file access",
      503,
      "host_offline",
      {
        workspaceId,
        hostId: workspace.hostId,
        reason: "host_file_access_unsupported",
      },
    );
  }
  const mapping = getPathMappingForWorkspace(userId, workspace.id);
  if (!mapping || mapping.state !== "verified" || !mapping.hostRoot) {
    throw new ProjectDefinitionError(
      "The bound Workspace has no verified path mapping",
      503,
      "host_offline",
      { workspaceId, hostId: workspace.hostId, reason: "workspace_path_unverified" },
    );
  }
  const root = path.resolve(mapping.hostRoot);
  try {
    assertFencedPath(root, root);
    const stat = fs.lstatSync(root);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error("not a real directory");
    }
  } catch {
    throw new ProjectDefinitionError(
      "The bound Workspace root is not a verified real directory",
      503,
      "host_offline",
      { workspaceId, hostId: workspace.hostId },
    );
  }

  const snapshot = assertProjectDefinitionReadable(
    readProjectDefinitionSource(root, project),
  );
  return {
    root,
    workspaceId,
    hostId: workspace.hostId,
    source: snapshot.source,
    currentDefinition: snapshot.definition,
    definitionFiles: snapshot.files.map((file) => ({
      path: file.path,
      digest: file.digest,
      bytes: file.bytes,
    })),
  };
}

function buildTargetDefinition(
  context: InitializationContext,
  input: ProjectInitializationInput,
): ProjectDefinitionV2 {
  if (context.source === "project-v2") return context.currentDefinition;
  const supplied = validateInitializationInput(input);
  const documentPaths = defaultDocumentPaths({
    ...context.currentDefinition.documentPaths,
    ...supplied.documentPaths,
  });
  return {
    schemaVersion: 2,
    projectId: context.currentDefinition.projectId,
    name: context.currentDefinition.name,
    areas: supplied.areas,
    goals: supplied.goals,
    scope: supplied.scope,
    documentPaths,
  };
}

function planFile(
  context: InitializationContext,
  relPath: string,
  content: string,
): ProjectInitializationFilePlan {
  const absPath = path.resolve(context.root, relPath);
  try {
    assertFencedPath(context.root, absPath);
    const existing = readBoundedFile(absPath, MAX_INIT_BYTES);
    if (existing) {
      return {
        path: relPath,
        action: "skipped_exists",
        bytes: existing.bytes,
        content: null,
        digest: projectFileDigest(existing.content),
        code: null,
        message: "Existing user file preserved",
      };
    }
    if (!isTargetWritable(context.root, absPath)) {
      return {
        path: relPath,
        action: "conflict",
        bytes: null,
        content: null,
        digest: null,
        code: "path_forbidden",
        message: "Target or its nearest existing parent is not writable",
      };
    }
    return {
      path: relPath,
      action: "would_create",
      bytes: Buffer.byteLength(content, "utf8"),
      content,
      digest: projectFileDigest(content),
      code: null,
      message: null,
    };
  } catch (error) {
    return {
      path: relPath,
      action: "conflict",
      bytes: null,
      content: null,
      digest: null,
      code:
        error instanceof McpSkillsError
          ? error.status === 403
            ? "path_forbidden"
            : error.code
          : "internal_error",
      message:
        error instanceof McpSkillsError
          ? error.message.replace(/[A-Za-z]:[\\/][^\s]+/g, "<local-path>")
          : "target path could not be inspected",
    };
  }
}

function replaceWithConfigConflict(
  plans: ProjectInitializationFilePlan[],
  relPath: string,
  field: string,
  projectYamlValue: string,
  legacyValue: string,
): void {
  const index = plans.findIndex((plan) => plan.path === relPath);
  if (index < 0) return;
  plans[index] = {
    path: relPath,
    action: "conflict",
    bytes: null,
    content: null,
    digest: null,
    code: "config_source_conflict",
    message: `${field} ${projectYamlValue} conflicts with pm.json ${legacyValue}`,
  };
}

function isTargetWritable(root: string, absPath: string): boolean {
  let current = path.dirname(absPath);
  while (current !== root) {
    if (fs.existsSync(current)) break;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
  try {
    const stat = fs.lstatSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    if ((stat.mode & 0o222) === 0) return false;
    fs.accessSync(current, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function classifyWriteError(error: unknown, root: string, absPath: string): string {
  if (error instanceof ProjectDefinitionError) return error.code;
  if (error instanceof McpSkillsError) {
    if (error.status === 403) return "path_forbidden";
    if (error.status === 409) return "revision_conflict";
  }
  if (!isTargetWritable(root, absPath)) return "path_forbidden";
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "EACCES" || code === "EPERM" || code === "EROFS") return "path_forbidden";
  return "internal_error";
}

function fileSize(absPath: string): number | null {
  try {
    const stat = fs.lstatSync(absPath);
    return stat.isFile() ? stat.size : null;
  } catch {
    return null;
  }
}

function createFileWithoutReplacement(root: string, target: string, content: string): void {
  const parent = path.dirname(target);
  fs.mkdirSync(parent, { recursive: true });
  assertFencedPath(root, target);
  const temporary = path.join(parent, `.project-init-${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, content, { encoding: "utf8", mode: 0o644, flag: "wx" });
    // Linking the completed file fails if any entry appeared at the target.
    fs.linkSync(temporary, target);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function renderProjectMarkdown(definition: ProjectDefinitionV2): string {
  const lines = [`# ${definition.name}`, "", "## Scope", ""];
  lines.push(definition.scope ?? "_Not specified._");
  lines.push("", "## Areas", "");
  if (definition.areas.length === 0) lines.push("_No areas declared._");
  else {
    for (const area of definition.areas) {
      lines.push(`- ${area.name}${area.owner ? ` (${area.owner})` : ""}`);
    }
  }
  lines.push("", "## Goals", "");
  if (definition.goals.length === 0) lines.push("_No goals declared._");
  else {
    for (const goal of definition.goals) {
      if (typeof goal === "string") lines.push(`- ${goal}`);
      else {
        lines.push(`- ${goal.id ? `${goal.id}: ` : ""}${goal.title}`);
      }
    }
  }
  lines.push("", "## Document Paths", "");
  for (const key of [
    "project",
    "roadmap",
    "issues",
    "okr",
    "reviews",
    "milestones",
    "adr",
    "agents",
    "changelog",
  ] as const) {
    lines.push(`- ${key}: \`${definition.documentPaths[key]}\``);
  }
  return `${lines.join("\n")}\n`;
}
