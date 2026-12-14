import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getPathMappingForWorkspace } from "../db.js";
import { assertFencedPath, readBoundedFile } from "../mcpSkills/fsFence.js";
import { getProjectDefinitionForResolution } from "./projectDefinition.js";
import { projectDefinitionDigest } from "./projectDefinitionConfig.js";
import { ProjectDefinitionError, type ProjectDefinitionV2 } from "./projectDefinitionTypes.js";

export const PROJECT_TEMPLATE_VERSION = "1.0.0";
export const PROJECT_TEMPLATE_IDS = [
  "project", "roadmap", "task", "okr", "milestone", "adr", "review", "artifact",
] as const;
export type ProjectTemplateId = typeof PROJECT_TEMPLATE_IDS[number];
export interface ProjectTemplateInput {
  preset?: "minimal" | "extended";
  templates?: ProjectTemplateId[];
}
export interface TemplateFile {
  template: ProjectTemplateId;
  path: string;
  action: "would_create" | "skipped_exists" | "conflict";
  content: string | null;
  digest: string | null;
  code: string | null;
}
const MINIMAL: readonly ProjectTemplateId[] = ["project", "roadmap", "task"];

export function previewProjectTemplates(userId: string, projectId: string, input: ProjectTemplateInput) {
  const { root, definition, workspaceId } = context(userId, projectId);
  const templates = selection(input);
  const paths = new Set<string>();
  const files: TemplateFile[] = templates.map((template) => {
    const sample = renderTemplate(template, definition, templates);
    const absolute = path.resolve(root, sample.path);
    try {
      assertFencedPath(root, absolute);
      if (paths.has(sample.path)) throw new Error("template_path_collision");
      paths.add(sample.path);
      const existing = readBoundedFile(absolute, 512 * 1024);
      return {
        template, path: sample.path,
        action: existing ? "skipped_exists" : "would_create",
        content: existing ? null : sample.content,
        digest: projectDefinitionDigest(existing?.content ?? sample.content), code: null,
      };
    } catch {
      return { template, path: sample.path, action: "conflict", content: null, digest: null, code: "path_forbidden" };
    }
  });
  return {
    revision: "project-templates-preview-v1" as const,
    templateVersion: PROJECT_TEMPLATE_VERSION,
    projectId, workspaceId, templates, files,
    previewDigest: projectDefinitionDigest({ projectId, workspaceId, definition, templates, files }),
    references: {
      agents: definition.documentPaths.agents,
      changelog: definition.documentPaths.changelog,
      createdByThisOperation: false as const,
    },
  };
}

export function confirmProjectTemplates(
  userId: string, projectId: string, input: ProjectTemplateInput, previewDigest: string,
) {
  const preview = previewProjectTemplates(userId, projectId, input);
  if (!previewDigest || previewDigest !== preview.previewDigest) {
    throw new ProjectDefinitionError("Template preview is stale", 409, "revision_conflict");
  }
  if (preview.files.some((file) => file.action === "conflict")) {
    throw new ProjectDefinitionError("Template targets conflict", 409, "path_forbidden", { files: preview.files });
  }
  const { root } = context(userId, projectId);
  const files = preview.files.map((file) => {
    if (file.action === "skipped_exists") return { path: file.path, action: "skipped_exists", code: null };
    const target = path.resolve(root, file.path);
    let temporary: string | null = null;
    try {
      assertFencedPath(root, target);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      assertFencedPath(root, target);
      temporary = path.join(path.dirname(target), `.template-${crypto.randomUUID()}.tmp`);
      fs.writeFileSync(temporary, file.content!, { flag: "wx", mode: 0o644 });
      fs.linkSync(temporary, target);
      return { path: file.path, action: "created", code: null };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return {
        path: file.path, action: code === "EEXIST" ? "skipped_exists" : "failed",
        code: code === "EEXIST" ? null : "write_failed",
      };
    } finally {
      if (temporary) {
        try { fs.rmSync(temporary, { force: true }); } catch {
          // A cleanup failure must not hide committed files or stop remaining writes.
        }
      }
    }
  });
  const result = {
    revision: "project-templates-confirm-v1", projectId,
    templateVersion: PROJECT_TEMPLATE_VERSION, files,
    changed: files.some((file) => file.action === "created"),
    partial: files.some((file) => file.action === "failed"),
  };
  if (result.partial) {
    throw new ProjectDefinitionError("Template initialization partially completed; preview again before recovery",
      500, "project_init_partial_failure", { result });
  }
  return result;
}

function context(userId: string, projectId: string) {
  const model = getProjectDefinitionForResolution(userId, projectId);
  const mapping = getPathMappingForWorkspace(userId, model.workspaceId);
  if (!mapping?.hostRoot || mapping.state !== "verified") {
    throw new ProjectDefinitionError("Workspace mapping unavailable", 503, "host_offline");
  }
  return { root: path.resolve(mapping.hostRoot), definition: model.definition, workspaceId: model.workspaceId };
}

function selection(input: ProjectTemplateInput): ProjectTemplateId[] {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ProjectDefinitionError("Invalid template selection", 400, "validation_failed");
  }
  if (input.preset !== undefined && input.preset !== "minimal" && input.preset !== "extended") {
    throw new ProjectDefinitionError("Unknown template preset", 400, "validation_failed");
  }
  const requested = input.templates ?? (input.preset === "extended" ? PROJECT_TEMPLATE_IDS : MINIMAL);
  if (!Array.isArray(requested) || requested.some((id) => !PROJECT_TEMPLATE_IDS.includes(id))) {
    throw new ProjectDefinitionError("Unknown template selection", 400, "validation_failed");
  }
  return [...new Set(requested)];
}

function renderTemplate(id: ProjectTemplateId, definition: ProjectDefinitionV2, selected: ProjectTemplateId[]) {
  const p = definition.documentPaths;
  const projectRef = definition.projectId;
  const krRef = `sovrel-ref:v1:${JSON.stringify([definition.projectId, "kr", "okr:EXAMPLE", "KR-EXAMPLE"])}`;
  const taskRef = `sovrel-ref:v1:${JSON.stringify([definition.projectId, "work-item", "markdown", "MD-EXAMPLE"])}`;
  const link = (from: string, to: string) => path.posix.relative(path.posix.dirname(from), to) || path.posix.basename(to);
  const taskPath = `${p.issues}/MD-EXAMPLE-template.md`;
  switch (id) {
    case "project": return { path: p.project, content: `# ${definition.name}\n\nProject: \`${projectRef}\`\n\n## Scope\n\n${definition.scope ?? "Define the project scope."}\n\n## Documents\n\n${selected.includes("roadmap") ? `- [Roadmap](${link(p.project, p.roadmap)})\n` : ""}- Instructions: \`${p.agents}\`\n- Change history: \`${p.changelog}\`\n` };
    case "roadmap": return { path: p.roadmap, content: `# ${definition.name} Roadmap\n\nProject: \`${projectRef}\`\n\n## Phase M1: Initial delivery\n\n${selected.includes("task") ? `- [Example task](${link(p.roadmap, taskPath)})\n\n` : ""}Task status is authoritative in its task card.\n` };
    case "task": return { path: taskPath, content: `---\nschemaVersion: 2\nid: MD-EXAMPLE\ntitle: Example task\ntype: task\nphase: M1\nstatus: inbox\npriority: p2\nownerFiles: []\ndependsOn: []\nparentRef: null\ngithubIssue: null\nlabels: []\nkeyResultRefs: ${selected.includes("okr") ? JSON.stringify([krRef]) : "[]"}\n---\n\n## Goal\n\nReplace this example with a bounded deliverable.\n\nProject: \`${projectRef}\`\n\n## Acceptance Criteria\n\n- [ ] Describe verifiable completion evidence.\n` };
    case "okr": return { path: `${p.okr}/EXAMPLE.md`, content: `# Example objective\n\nProject: \`${projectRef}\`\n\n## O-EXAMPLE\n\n### KR-EXAMPLE\n\nReference: \`${krRef}\`\n\nDefine a measurable outcome and baseline.${selected.includes("task") ? ` Task contribution: \`${taskRef}\`.` : ""}\n` };
    case "milestone": return { path: `${p.milestones}/EXAMPLE.md`, content: `# Example milestone\n\nProject: \`${projectRef}\`\n\n## Scope\n\n${selected.includes("task") ? `- [Example task](${link(`${p.milestones}/EXAMPLE.md`, taskPath)})\n` : "Define the bounded delivery scope.\n"}\n## Acceptance\n\nRecord human acceptance separately from Run completion.\n` };
    case "adr": return { path: `${p.adr}/0000-example.md`, content: `# ADR 0000: Example decision\n\nProject: \`${projectRef}\`\n\n## Context\n\nDescribe the constraint.\n\n## Decision\n\nRecord the chosen approach.\n\n## Consequences\n\nRecord tradeoffs.\n` };
    case "review": return { path: `${p.reviews}/EXAMPLE.md`, content: `# Example review\n\nProject: \`${projectRef}\`\n\n## Evidence\n\n${selected.includes("task") ? `Task: \`${taskRef}\`\n\n` : ""}## Findings\n\nRecord observations and follow-up references without copying task status.\n` };
    case "artifact": return { path: `${p.reviews}/ARTIFACT-EXAMPLE.md`, content: `# Example artifact reference\n\nProject: \`${projectRef}\`\n${selected.includes("task") ? `Task: \`${taskRef}\`\n` : ""}\n## Result reference\n\nAdd a repository-relative file or immutable result reference and its evidence digest.\n\n## Acceptance\n\nPending explicit human acceptance; a completed Run is not acceptance.\n` };
  }
}
