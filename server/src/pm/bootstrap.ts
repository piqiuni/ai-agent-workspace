import fs from "node:fs";
import path from "node:path";
import { assertFencedPath, atomicWriteFile, McpSkillsError } from "../mcpSkills/fsFence.js";
import { BUILTIN_PM_SKILLS, type BuiltinPmSkillDefinition } from "./builtinSkills.js";
import type { PmMode } from "./types.js";

export type BootstrapFileActionStatus = "created" | "updated" | "skipped_exists" | "would_create";

export interface BootstrapFileEntry {
  path: string;
  action: BootstrapFileActionStatus;
  reason?: string;
}

export interface BootstrapPmResult {
  mode: PmMode;
  dryRun: boolean;
  files: BootstrapFileEntry[];
}

export type SkillSyncTarget = "agents" | "claude" | "codex";

export interface BootstrapPmOptions {
  mode?: PmMode;
  mdRoot?: string;
  roadmapPath?: string;
  dryRun?: boolean;
  includeGitHubTemplates?: boolean;
  projectName?: string;
}

export interface SyncPmSkillsOptions {
  targets?: readonly SkillSyncTarget[];
  dryRun?: boolean;
  overwrite?: boolean;
}

const DEFAULT_FILE_MODE = 0o644;

function defaultPmJson(projectName: string, roadmapPath: string): string {
  return JSON.stringify(
    {
      schemaVersion: 1,
      projectName,
      mode: "markdown",
      issuesDir: "issues",
      roadmapPath,
    },
    null,
    2,
  ) + "\n";
}

function defaultRoadmapMarkdown(projectName: string): string {
  return `# ${projectName} Roadmap

Track active milestones and phases here. Link individual task cards under \`.sovrel/issues/\`.

## Phase M1: Foundation

- Initial setup and core deliverables

## Phase M2: Integration

- UI workflows and end-to-end verification
`;
}

function defaultGitHubIssueTemplate(): string {
  return `---
name: Sovrel Work Item
about: Track a bounded task compatible with Sovrel PlanView & Worktrees
title: "[feat]: "
labels: sovrel-pm
---

## Goal
Describe what this change delivers and what stays out of scope.

## Owner Files
- \`src/example/**\`

## Acceptance Criteria (DoD)
- [ ] Unit tests pass
- [ ] Lint & typecheck pass
`;
}

function defaultGitHubWorkflowDoc(projectName: string): string {
  return `# ${projectName} GitHub PM Workflow

Sovrel connects to GitHub Issues, Sub-Issues (\`gh >= 2.94\`), Milestones, and Projects v2 via the host \`gh\` CLI session.
No GitHub tokens are stored in Sovrel's SQLite database.
`;
}

function applySafeFile(
  repoRoot: string,
  relPath: string,
  content: string,
  dryRun: boolean,
  overwrite = false,
): BootstrapFileEntry {
  const normalizedRel = relPath.replace(/\\/g, "/");
  const absPath = path.resolve(repoRoot, relPath);
  assertFencedPath(repoRoot, absPath);

  const exists = fs.existsSync(absPath);
  if (exists && !overwrite) {
    return {
      path: normalizedRel,
      action: "skipped_exists",
      reason: "Existing user file preserved",
    };
  }

  if (dryRun) {
    return {
      path: normalizedRel,
      action: exists ? "updated" : "would_create",
    };
  }

  assertFencedPath(repoRoot, absPath);
  atomicWriteFile(absPath, content, DEFAULT_FILE_MODE);
  return {
    path: normalizedRel,
    action: exists ? "updated" : "created",
  };
}

export function previewOrBootstrapProjectPm(
  repoRoot: string,
  options: BootstrapPmOptions = {},
): BootstrapPmResult {
  const resolvedRoot = path.resolve(repoRoot);
  const mode: PmMode = options.mode === "github" ? "github" : "markdown";
  const mdRoot = (options.mdRoot?.trim() || ".sovrel").replace(/\\/g, "/");
  const roadmapPath = (options.roadmapPath?.trim() || "docs/roadmap.md").replace(/\\/g, "/");
  const dryRun = options.dryRun === true;
  const projectName = options.projectName?.trim() || path.basename(resolvedRoot) || "Project";

  // Verify boundary paths before planning any outputs.
  assertFencedPath(resolvedRoot, path.resolve(resolvedRoot, mdRoot));
  assertFencedPath(resolvedRoot, path.resolve(resolvedRoot, roadmapPath));

  const planned: Array<{ relPath: string; content: string }> = [];
  if (mode === "markdown" || options.includeGitHubTemplates !== true) {
    planned.push(
      { relPath: `${mdRoot}/pm.json`, content: defaultPmJson(projectName, roadmapPath) },
      { relPath: `${mdRoot}/issues/.gitkeep`, content: "" },
      { relPath: roadmapPath, content: defaultRoadmapMarkdown(projectName) },
    );
  }
  if (mode === "github" || options.includeGitHubTemplates === true) {
    planned.push(
      {
        relPath: ".github/ISSUE_TEMPLATE/sovrel-work-item.md",
        content: defaultGitHubIssueTemplate(),
      },
      {
        relPath: "docs/github-workflow.md",
        content: defaultGitHubWorkflowDoc(projectName),
      },
    );
  }

  const files = planned.map((entry) =>
    applySafeFile(resolvedRoot, entry.relPath, entry.content, dryRun, false),
  );

  return { mode, dryRun, files };
}

export function previewOrSyncPmSkills(
  repoRoot: string,
  options: SyncPmSkillsOptions = {},
): BootstrapFileEntry[] {
  const resolvedRoot = path.resolve(repoRoot);
  const dryRun = options.dryRun === true;
  const overwrite = options.overwrite === true;
  const rawTargets = options.targets && options.targets.length > 0
    ? options.targets
    : (["agents", "claude"] as const);

  const validTargets: SkillSyncTarget[] = [];
  for (const target of rawTargets) {
    if (target !== "agents" && target !== "claude" && target !== "codex") {
      throw new McpSkillsError(`unsupported skill sync target: ${String(target)}`, 400);
    }
    if (!validTargets.includes(target)) validTargets.push(target);
  }

  const entries: BootstrapFileEntry[] = [];
  for (const target of validTargets) {
    const baseDir = `.${target}/skills`;
    for (const skill of BUILTIN_PM_SKILLS as readonly BuiltinPmSkillDefinition[]) {
      const rel = `${baseDir}/${skill.id}/SKILL.md`;
      entries.push(applySafeFile(resolvedRoot, rel, skill.content, dryRun, overwrite));
    }
  }

  return entries;
}
