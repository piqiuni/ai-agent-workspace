import fs from "node:fs";
import path from "node:path";
import { listHosts, listProjects, listWorkspaces } from "../db.js";
import {
  verifiedWorkspaceScope,
  verifiedWorkspaceScopeForRoot,
  verifiedWorkspaceScopes,
  WorkspaceScopeError,
  type VerifiedWorkspaceScope,
} from "../hostPathScope.js";
import {
  assertFencedPath,
  atomicWriteFile,
  isPathWithinRoot,
  McpSkillsError,
  normalizeComparePath,
  readBoundedFile,
  resolveHomeDir,
} from "./fsFence.js";
import { BUILTIN_PM_SKILLS } from "../pm/builtinSkills.js";

export const SKILL_SCOPES = ["global", "project"] as const;
export type SkillScope = (typeof SKILL_SCOPES)[number];

export type SkillClient = "codex" | "claude" | "agy";

export const GLOBAL_SKILL_SOURCES = ["agents", "codex", "claude", "agy"] as const;
export const PROJECT_SKILL_SOURCES = ["agents", "claude", "agy"] as const;
export type SkillSource = "agents" | "codex" | "claude" | "agy";

export const SKILL_ID_PATTERN = /^[a-z0-9][a-z0-9-_]{0,63}$/;
export const SKILL_MAX_BYTES = 64 * 1024;
export const SKILL_PREVIEW_MAX_CHARS = 240;
export const SKILL_FILE_NAME = "SKILL.md";
export const SKILL_DISABLED_MARKER = ".sovrel-disabled";
const MAX_SKILLS_PER_ROOT = 200;

export interface VerifiedLocalWorkspaceSummary {
  id: string;
  projectId: string | null;
  projectName: string | null;
  label: string;
}

export interface SkillSummary {
  id: string;
  scope: SkillScope;
  source: SkillSource;
  sourceLabel: string;
  workspaceId: string | null;
  workspaceName?: string | null;
  clients?: SkillClient[];
  origin?: string;
  name: string;
  description: string;
  enabled: boolean;
  bytes: number;
  preview: string;
  updatedAt: number;
}

export interface SkillDetail extends SkillSummary {
  content: string;
}

export interface SkillsListResponse {
  skills: SkillSummary[];
  workspaces: VerifiedLocalWorkspaceSummary[];
  activeWorkspaceId: string | null;
  warnings: string[];
}

export interface SkillScopeTarget {
  workspaceId?: string;
  workspacePath?: string;
}

export interface UpsertSkillInput {
  content?: string;
  enabled?: boolean;
  workspaceId?: string;
  workspacePath?: string;
}

function skillsHomeDir(): string {
  const override = process.env.CODEX_HUB_SKILLS_HOME?.trim();
  return override ? path.resolve(override) : resolveHomeDir();
}

export function isSkillScope(value: string): value is SkillScope {
  return value === "global" || value === "project";
}

export function isAllowedSkillSource(scope: SkillScope, source: string): source is SkillSource {
  if (scope === "global") {
    return source === "agents" || source === "codex" || source === "claude" || source === "agy";
  }
  return source === "agents" || source === "claude" || source === "agy";
}

function clientsForSource(source: SkillSource): SkillClient[] {
  if (source === "agents") return ["codex", "claude", "agy"];
  return [source];
}

export function assertValidSkillId(id: string): string {
  const value = String(id ?? "").trim();
  if (!SKILL_ID_PATTERN.test(value)) {
    throw new McpSkillsError(
      "skill id must match ^[a-z0-9][a-z0-9-_]{0,63}$",
      400,
      "validation_failed",
    );
  }
  return value;
}

function globalRootDir(source: SkillSource): string {
  const home = skillsHomeDir();
  if (source === "agents") return path.join(home, ".agents", "skills");
  if (source === "codex") return path.join(home, ".codex", "skills");
  if (source === "agy") return path.join(home, ".gemini", "config", "skills");
  return path.join(home, ".claude", "skills");
}

function globalRootCandidates(source: SkillSource): Array<{ dir: string; origin: string }> {
  const home = skillsHomeDir();
  if (source === "agents") return [{ dir: path.join(home, ".agents", "skills"), origin: "~/.agents/skills" }];
  if (source === "codex") return [{ dir: path.join(home, ".codex", "skills"), origin: "~/.codex/skills" }];
  if (source === "agy") {
    return [
      { dir: path.join(home, ".gemini", "config", "skills"), origin: "~/.gemini/config/skills" },
      { dir: path.join(home, ".gemini", "antigravity", "skills"), origin: "~/.gemini/antigravity/skills" },
    ];
  }
  return [{ dir: path.join(home, ".claude", "skills"), origin: "~/.claude/skills" }];
}

function projectRootDir(workspaceRoot: string, source: "agents" | "claude" | "agy"): string {
  if (source === "agents") return path.join(workspaceRoot, ".agents", "skills");
  if (source === "agy") return path.join(workspaceRoot, ".gemini", "skills");
  return path.join(workspaceRoot, ".claude", "skills");
}

function enabledLocalHosts(userId: string) {
  return listHosts(userId).filter(
    (host) => host.config.kind === "local" && host.config.enabled !== false,
  );
}

export function listVerifiedLocalWorkspaces(userId: string): VerifiedLocalWorkspaceSummary[] {
  const projectNames = new Map(listProjects(userId).map((project) => [project.id, project.name]));
  const workspacesById = new Map(listWorkspaces(userId).map((ws) => [ws.id, ws]));
  const result: VerifiedLocalWorkspaceSummary[] = [];
  const seen = new Set<string>();

  for (const host of enabledLocalHosts(userId)) {
    for (const scope of verifiedWorkspaceScopes(userId, host)) {
      if (seen.has(scope.workspaceId)) continue;
      seen.add(scope.workspaceId);
      const ws = workspacesById.get(scope.workspaceId);
      const projectId = ws?.projectId ?? null;
      const projectName = projectId ? (projectNames.get(projectId) ?? null) : null;
      const base = path.basename(scope.root.replace(/[\\/]+$/, "")) || scope.workspaceId;
      result.push({
        id: scope.workspaceId,
        projectId,
        projectName,
        label: projectName ? `${projectName} / ${base}` : base,
      });
    }
  }
  return result;
}

function resolveAuthorizedProjectScope(
  userId: string,
  target: SkillScopeTarget,
): VerifiedWorkspaceScope {
  const workspaceId = target.workspaceId?.trim() ?? "";
  const workspacePath = target.workspacePath?.trim() ?? "";
  if (!workspaceId && !workspacePath) {
    throw new McpSkillsError(
      "verified workspaceId or workspacePath is required for project skills",
      400,
      "validation_failed",
    );
  }

  const localHosts = enabledLocalHosts(userId);
  if (localHosts.length === 0) {
    throw new McpSkillsError(
      "no enabled local host with verified workspaces is available",
      403,
      "forbidden",
    );
  }

  let lastScopeError: WorkspaceScopeError | null = null;
  for (const host of localHosts) {
    try {
      if (workspaceId) {
        return verifiedWorkspaceScope(userId, host, workspaceId);
      }
      return verifiedWorkspaceScopeForRoot(userId, host, workspacePath);
    } catch (error) {
      if (error instanceof WorkspaceScopeError) {
        lastScopeError = error;
        continue;
      }
      throw error;
    }
  }

  throw new McpSkillsError(
    lastScopeError?.message ?? "workspace path is not a verified local workspace",
    lastScopeError?.status === 404 ? 404 : 403,
    lastScopeError?.code ?? "forbidden",
  );
}

export function parseSkillFrontmatter(markdown: string): {
  name: string | null;
  description: string | null;
  preview: string;
} {
  const normalized = markdown.replace(/\r\n/g, "\n");
  let name: string | null = null;
  let description: string | null = null;
  let body = normalized;

  if (normalized.startsWith("---\n")) {
    const endIdx = normalized.indexOf("\n---", 4);
    if (endIdx !== -1) {
      const afterDash = endIdx + 4;
      const nextChar = normalized[afterDash];
      if (nextChar === "\n" || nextChar === undefined) {
        const frontmatter = normalized.slice(4, endIdx);
        body = nextChar === "\n" ? normalized.slice(afterDash + 1) : "";
        for (const line of frontmatter.split("\n")) {
          const match = /^\s*(name|description)\s*:\s*(.*?)\s*$/i.exec(line);
          if (!match) continue;
          const field = match[1]!.toLowerCase();
          let value = match[2] ?? "";
          if (
            (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
            (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
          ) {
            value = value.slice(1, -1);
          }
          value = value.trim();
          if (!value) continue;
          if (field === "name" && name === null) name = value.slice(0, 120);
          if (field === "description" && description === null) description = value.slice(0, 400);
        }
      }
    }
  }

  const trimmedBody = body.trim().replace(/\n{3,}/g, "\n\n");
  const preview =
    trimmedBody.length > SKILL_PREVIEW_MAX_CHARS
      ? `${trimmedBody.slice(0, SKILL_PREVIEW_MAX_CHARS)}…`
      : trimmedBody;

  return { name, description, preview };
}

function isSkillDisabled(rootDir: string, skillDir: string): boolean {
  const markerPath = path.join(skillDir, SKILL_DISABLED_MARKER);
  assertFencedPath(rootDir, markerPath);
  try {
    const stat = fs.lstatSync(markerPath);
    if (stat.isSymbolicLink()) {
      throw new McpSkillsError("symbolic link disabled marker is not allowed", 403, "forbidden");
    }
    return stat.isFile();
  } catch (error) {
    if (error instanceof McpSkillsError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new McpSkillsError("could not inspect skill state", 500);
  }
}

function readSkillEntry(
  rootDir: string,
  scope: SkillScope,
  source: SkillSource,
  id: string,
  workspaceId: string | null,
  meta?: { workspaceName?: string | null; origin?: string },
): SkillDetail {
  const skillDir = path.join(rootDir, id);
  const skillFile = path.join(skillDir, SKILL_FILE_NAME);
  assertFencedPath(rootDir, skillFile);

  const read = readBoundedFile(skillFile, SKILL_MAX_BYTES);
  if (!read) {
    throw new McpSkillsError("skill not found", 404, "not_found");
  }
  const enabled = !isSkillDisabled(rootDir, skillDir);
  const parsed = parseSkillFrontmatter(read.content);
  return {
    id,
    scope,
    source,
    sourceLabel: `${scope}:${source}`,
    workspaceId,
    workspaceName: meta?.workspaceName ?? null,
    clients: clientsForSource(source),
    origin: meta?.origin ?? `${scope}:${source}`,
    name: parsed.name ?? id,
    description: parsed.description ?? "",
    enabled,
    bytes: read.bytes,
    preview: parsed.preview,
    updatedAt: Math.round(read.mtimeMs),
    content: read.content,
  };
}

function scanSkillRoot(
  rootDir: string,
  scope: SkillScope,
  source: SkillSource,
  workspaceId: string | null,
  warnings: string[],
  meta?: { workspaceName?: string | null; origin?: string },
): SkillSummary[] {
  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(rootDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    warnings.push(`${scope}:${source}: unreadable root`);
    return [];
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    warnings.push(`${scope}:${source}: skipped non-directory or symlink root`);
    return [];
  }

  const rootReal = fs.realpathSync(rootDir);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    warnings.push(`${scope}:${source}: failed to list skills`);
    return [];
  }

  const skills: SkillSummary[] = [];
  for (const entry of entries) {
    if (skills.length >= MAX_SKILLS_PER_ROOT) break;
    if (!SKILL_ID_PATTERN.test(entry.name)) continue;
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;

    const skillDir = path.join(rootDir, entry.name);
    try {
      const dirReal = fs.realpathSync(skillDir);
      if (!isPathWithinRoot(rootReal, dirReal)) continue;
      const detail = readSkillEntry(rootDir, scope, source, entry.name, workspaceId, meta);
      const { content: _omitted, ...summary } = detail;
      skills.push(summary);
    } catch {
      // Skip malformed, oversized, symlinked, or missing SKILL.md directories safely.
      continue;
    }
  }
  return skills;
}

function resolveTargetRoot(
  userId: string,
  scope: SkillScope,
  source: SkillSource,
  target: SkillScopeTarget,
): { rootDir: string; workspaceId: string | null; baseBoundary: string } {
  if (!isAllowedSkillSource(scope, source)) {
    throw new McpSkillsError(`source ${source} is not allowed for scope ${scope}`, 400);
  }
  if (scope === "global") {
    const home = skillsHomeDir();
    return {
      rootDir: globalRootDir(source),
      workspaceId: null,
      baseBoundary: home,
    };
  }
  const verified = resolveAuthorizedProjectScope(userId, target);
  return {
    rootDir: projectRootDir(verified.root, source as "agents" | "claude"),
    workspaceId: verified.workspaceId,
    baseBoundary: verified.root,
  };
}

export function listSkills(userId: string, target: SkillScopeTarget = {}): SkillsListResponse {
  const warnings: string[] = [];
  const skills: SkillSummary[] = [];
  const workspaces = listVerifiedLocalWorkspaces(userId);

  for (const source of GLOBAL_SKILL_SOURCES) {
    for (const candidate of globalRootCandidates(source)) {
      skills.push(
        ...scanSkillRoot(candidate.dir, "global", source, null, warnings, {
          origin: candidate.origin,
        }),
      );
    }
  }

  let activeWorkspaceId: string | null = null;
  if (target.workspaceId?.trim() || target.workspacePath?.trim()) {
    const verified = resolveAuthorizedProjectScope(userId, target);
    activeWorkspaceId = verified.workspaceId;
    const wsName =
      workspaces.find((w) => w.id === verified.workspaceId)?.label ??
      path.basename(verified.root.replace(/[\\/]+$/, ""));
    for (const source of PROJECT_SKILL_SOURCES) {
      const origin =
        source === "agents"
          ? ".agents/skills"
          : source === "agy"
            ? ".gemini/skills"
            : ".claude/skills";
      skills.push(
        ...scanSkillRoot(
          projectRootDir(verified.root, source),
          "project",
          source,
          verified.workspaceId,
          warnings,
          { workspaceName: wsName, origin },
        ),
      );
    }
  }

  skills.sort((a, b) => {
    if (a.scope !== b.scope) return a.scope === "project" ? -1 : 1;
    if (a.source !== b.source) return a.source.localeCompare(b.source);
    return a.id.localeCompare(b.id);
  });

  return { skills, workspaces, activeWorkspaceId, warnings };
}

export function getSkill(
  userId: string,
  scope: SkillScope,
  source: SkillSource,
  rawId: string,
  target: SkillScopeTarget = {},
): SkillDetail {
  const id = assertValidSkillId(rawId);
  if (scope === "global" && source === "agy") {
    for (const candidate of globalRootCandidates("agy")) {
      try {
        return readSkillEntry(candidate.dir, scope, source, id, null, { origin: candidate.origin });
      } catch (err) {
        if (err instanceof McpSkillsError && err.status === 404) continue;
        throw err;
      }
    }
    throw new McpSkillsError("skill not found", 404, "not_found");
  }
  const { rootDir, workspaceId } = resolveTargetRoot(userId, scope, source, target);
  return readSkillEntry(rootDir, scope, source, id, workspaceId);
}

export function upsertSkill(
  userId: string,
  scope: SkillScope,
  source: SkillSource,
  rawId: string,
  input: UpsertSkillInput,
): SkillDetail {
  const id = assertValidSkillId(rawId);
  const { rootDir, workspaceId, baseBoundary } = resolveTargetRoot(userId, scope, source, {
    workspaceId: input.workspaceId,
    workspacePath: input.workspacePath,
  });

  const skillDir = path.join(rootDir, id);
  const skillFile = path.join(skillDir, SKILL_FILE_NAME);
  const markerPath = path.join(skillDir, SKILL_DISABLED_MARKER);

  // Fence from baseBoundary -> rootDir -> skillDir -> skillFile before any write.
  assertFencedPath(baseBoundary, rootDir);
  assertFencedPath(rootDir, skillFile);
  assertFencedPath(rootDir, markerPath);

  const hasContent = typeof input.content === "string";
  const hasEnabled = typeof input.enabled === "boolean";
  if (!hasContent && !hasEnabled) {
    throw new McpSkillsError("content or enabled is required", 400, "validation_failed");
  }

  if (hasContent) {
    const content = input.content!;
    if (content.includes("\u0000")) {
      throw new McpSkillsError("SKILL.md content cannot contain null bytes", 400);
    }
    const byteLength = Buffer.byteLength(content, "utf8");
    if (byteLength > SKILL_MAX_BYTES) {
      throw new McpSkillsError(
        `SKILL.md exceeds ${SKILL_MAX_BYTES} byte limit`,
        413,
        "payload_too_large",
      );
    }
    fs.mkdirSync(skillDir, { recursive: true, mode: 0o700 });
    assertFencedPath(rootDir, skillFile);
    atomicWriteFile(skillFile, content, 0o600);
  } else {
    // Toggle-only update must target an existing skill.
    const existing = readBoundedFile(skillFile, SKILL_MAX_BYTES);
    if (!existing) {
      throw new McpSkillsError("skill not found", 404, "not_found");
    }
  }

  if (hasEnabled) {
    assertFencedPath(rootDir, markerPath);
    if (input.enabled === false) {
      atomicWriteFile(markerPath, "disabled\n", 0o600);
    } else {
      try {
        const stat = fs.lstatSync(markerPath);
        if (stat.isSymbolicLink()) {
          throw new McpSkillsError("symbolic link marker cannot be removed", 403, "forbidden");
        }
        fs.unlinkSync(markerPath);
      } catch (error) {
        if (error instanceof McpSkillsError) throw error;
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw new McpSkillsError("could not update skill enabled state", 500);
        }
      }
    }
  }

  return readSkillEntry(rootDir, scope, source, id, workspaceId);
}

export function deleteSkill(
  userId: string,
  scope: SkillScope,
  source: SkillSource,
  rawId: string,
  target: SkillScopeTarget = {},
): { deleted: true; scope: SkillScope; source: SkillSource; id: string } {
  const id = assertValidSkillId(rawId);
  const { rootDir, baseBoundary } = resolveTargetRoot(userId, scope, source, target);
  const skillDir = path.join(rootDir, id);

  assertFencedPath(baseBoundary, rootDir);
  assertFencedPath(rootDir, skillDir);

  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(skillDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new McpSkillsError("skill not found", 404, "not_found");
    }
    throw new McpSkillsError("could not inspect skill directory", 500);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new McpSkillsError("symbolic link or non-directory skill cannot be deleted", 403);
  }

  const rootReal = fs.realpathSync(rootDir);
  const dirReal = fs.realpathSync(skillDir);
  if (
    normalizeComparePath(path.dirname(dirReal)) !== normalizeComparePath(rootReal) ||
    !isPathWithinRoot(rootReal, dirReal)
  ) {
    throw new McpSkillsError("canonical skill directory escapes controlled root", 403);
  }

  fs.rmSync(dirReal, { recursive: true, force: false });
  return { deleted: true, scope, source, id };
}

export function installBuiltinPmSkills(
  userId: string,
  options: {
    workspaceId?: string;
    workspacePath?: string;
    includeGlobalCodex?: boolean;
  } = {},
): SkillDetail[] {
  const installed: SkillDetail[] = [];
  const target: SkillScopeTarget = {
    workspaceId: options.workspaceId,
    workspacePath: options.workspacePath,
  };

  if (options.workspaceId || options.workspacePath) {
    for (const source of PROJECT_SKILL_SOURCES) {
      for (const skill of BUILTIN_PM_SKILLS) {
        installed.push(
          upsertSkill(userId, "project", source, skill.id, {
            content: skill.content,
            enabled: true,
            ...target,
          }),
        );
      }
    }
  }

  if (options.includeGlobalCodex) {
    for (const skill of BUILTIN_PM_SKILLS) {
      installed.push(
        upsertSkill(userId, "global", "codex", skill.id, {
          content: skill.content,
          enabled: true,
        }),
      );
    }
  }

  return installed;
}
