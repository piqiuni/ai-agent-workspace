import fs from "node:fs";
import path from "node:path";
import type { Request, Response } from "express";
import type { AuthenticatedRequest } from "../auth.js";
import {
  getHost,
  getPathMappingForWorkspace,
  listProjects,
  listWorkspaces,
} from "../db.js";
import {
  getOrDefaultProjectPmConfig,
  getProjectDefinitionWorkspaceId,
  getProjectPmConfig,
} from "../db/pmBindings.js";
import { listTaskWorkspaces } from "../db/taskWorkspaces.js";
import { assertFencedPath } from "../mcpSkills/fsFence.js";
import type { PmMode } from "./types.js";

const MAX_GIT_CONFIG_BYTES = 64 * 1024;

export interface ManagedPmCatalogWorkspace {
  id: string;
  projectId: string | null;
  hostId: string;
  hostName: string;
  hostKind: string;
  cwd: string;
  label: string;
  branch: string | null;
  kind: "checkout" | "worktree";
  verified: boolean;
  hasSovrelDir: boolean;
  hasProjectYaml: boolean;
  hasLegacyPmJson: boolean;
  hasIssuesDir: boolean;
  hasRoadmap: boolean;
  detectedGithubRepo: string | null;
}

export interface ManagedPmCatalogProject {
  id: string;
  name: string;
  mode: PmMode;
  syncGitHubBoard: boolean;
  pmConfigured: boolean;
  githubRepo: string | null;
  githubProjectNumber: number | null;
  definitionWorkspaceId: string | null;
  workspaceCount: number;
  detectedGithubRepo: string | null;
  hasSovrelDocs: boolean;
  workspaces: ManagedPmCatalogWorkspace[];
}

export interface ManagedPmCatalogTaskWorkspace {
  id: string;
  hostId: string;
  projectCwd: string;
  title: string;
  branchName: string | null;
  worktreePath: string | null;
  sessionCount: number;
}

export interface ManagedPmCatalog {
  source: "managed-only";
  queriedGitHubApi: false;
  projects: ManagedPmCatalogProject[];
  workspaces: ManagedPmCatalogWorkspace[];
  taskWorkspaces: ManagedPmCatalogTaskWorkspace[];
}

export function parseGitHubRepoFromRemoteUrl(rawUrl: string): string | null {
  const clean = rawUrl.trim();
  if (!clean) return null;
  const match =
    /^(?:git@github\.com:|ssh:\/\/git@github\.com\/|https?:\/\/(?:www\.)?github\.com\/)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(
      clean,
    );
  const slug = match?.[1]?.trim() ?? "";
  if (!slug || slug.includes("..")) return null;
  return slug;
}

function readBoundedText(filePath: string): string | null {
  try {
    const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) return null;
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(MAX_GIT_CONFIG_BYTES);
      const read = fs.readSync(fd, buf, 0, MAX_GIT_CONFIG_BYTES, 0);
      return buf.subarray(0, read).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

export function detectGitOriginRepo(rootDir: string): string | null {
  const dotGit = path.join(rootDir, ".git");
  const stat = fs.lstatSync(dotGit, { throwIfNoEntry: false });
  if (!stat) return null;

  let configPath: string | null = null;
  if (stat.isDirectory()) {
    configPath = path.join(dotGit, "config");
  } else if (stat.isFile()) {
    const pointer = readBoundedText(dotGit);
    const match = /^gitdir:\s*(.+)$/im.exec(pointer ?? "");
    if (!match?.[1]) return null;
    const gitDir = path.resolve(rootDir, match[1].trim());
    const directConfig = path.join(gitDir, "config");
    if (fs.existsSync(directConfig)) {
      configPath = directConfig;
    } else {
      const commonDirText = readBoundedText(path.join(gitDir, "commondir"));
      if (commonDirText?.trim()) {
        configPath = path.join(path.resolve(gitDir, commonDirText.trim()), "config");
      }
    }
  }
  if (!configPath) return null;

  const configText = readBoundedText(configPath);
  if (!configText) return null;

  let inOrigin = false;
  for (const rawLine of configText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/^\[/.test(line)) {
      inOrigin = /^\[remote\s+"origin"\]$/i.test(line);
      continue;
    }
    if (!inOrigin) continue;
    const urlMatch = /^url\s*=\s*(.+)$/i.exec(line);
    if (urlMatch?.[1]) {
      return parseGitHubRepoFromRemoteUrl(urlMatch[1]);
    }
  }
  return null;
}

function inspectLocalWorkspaceRoot(
  root: string,
  mdRoot: string,
  roadmapPath: string,
): {
  hasSovrelDir: boolean;
  hasProjectYaml: boolean;
  hasLegacyPmJson: boolean;
  hasIssuesDir: boolean;
  hasRoadmap: boolean;
  detectedGithubRepo: string | null;
} {
  const empty = {
    hasSovrelDir: false,
    hasProjectYaml: false,
    hasLegacyPmJson: false,
    hasIssuesDir: false,
    hasRoadmap: false,
    detectedGithubRepo: null,
  };
  try {
    assertFencedPath(root, root);
    const rootStat = fs.lstatSync(root, { throwIfNoEntry: false });
    if (!rootStat || !rootStat.isDirectory() || rootStat.isSymbolicLink()) return empty;
  } catch {
    return empty;
  }

  const isDir = (rel: string): boolean => {
    try {
      const st = fs.lstatSync(path.join(root, rel), { throwIfNoEntry: false });
      return Boolean(st && st.isDirectory() && !st.isSymbolicLink());
    } catch {
      return false;
    }
  };
  const isFile = (rel: string): boolean => {
    try {
      const st = fs.lstatSync(path.join(root, rel), { throwIfNoEntry: false });
      return Boolean(st && st.isFile() && !st.isSymbolicLink());
    } catch {
      return false;
    }
  };

  return {
    hasSovrelDir: isDir(".sovrel"),
    hasProjectYaml: isFile(".sovrel/project.yaml"),
    hasLegacyPmJson: isFile(".sovrel/pm.json"),
    hasIssuesDir: isDir(path.posix.join(mdRoot || ".sovrel", "issues")),
    hasRoadmap: isFile(roadmapPath || "docs/roadmap.md"),
    detectedGithubRepo: detectGitOriginRepo(root),
  };
}

function normalizeLocalPathKey(rawPath: string): string {
  const resolved = path.resolve(rawPath).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function detectGitHubRepoInLocalDir(candidateDir: string | null | undefined): string | null {
  const clean = typeof candidateDir === "string" ? candidateDir.trim() : "";
  if (!clean || !path.isAbsolute(clean)) return null;
  try {
    const resolved = path.resolve(clean);
    assertFencedPath(resolved, resolved);
    const stat = fs.lstatSync(resolved, { throwIfNoEntry: false });
    if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) return null;
    return detectGitOriginRepo(resolved);
  } catch {
    return null;
  }
}

export function inferLocalGithubRepoForProject(userId: string, projectId: string): string | null {
  const catalog = buildManagedPmCatalog(userId);
  return catalog.projects.find((entry) => entry.id === projectId)?.detectedGithubRepo ?? null;
}

/**
 * Strictly local/managed catalog built exclusively from Sovrel's already-managed
 * logical projects, workspaces, and task workspaces. Never invokes `gh repo list`
 * or any remote GitHub API.
 */
export function buildManagedPmCatalog(userId: string): ManagedPmCatalog {
  const projects = listProjects(userId);
  const allWorkspaces = listWorkspaces(userId);
  const allTaskWorkspaces = listTaskWorkspaces(userId);
  const storedConfigByProject = new Map(
    projects.map((project) => [project.id, getProjectPmConfig(userId, project.id)] as const),
  );
  const configByProject = new Map(
    projects.map((project) => [
      project.id,
      storedConfigByProject.get(project.id) ?? getOrDefaultProjectPmConfig(userId, project.id),
    ] as const),
  );

  const enrichedWorkspaces: ManagedPmCatalogWorkspace[] = allWorkspaces.map((workspace) => {
    const host = getHost(userId, workspace.hostId);
    const mapping = getPathMappingForWorkspace(userId, workspace.id);
    const isLocalEnabled = Boolean(
      host && host.config.enabled !== false && host.config.kind === "local",
    );
    const verified = Boolean(
      isLocalEnabled && mapping?.state === "verified" && mapping.hostRoot,
    );
    const projConfig = workspace.projectId ? configByProject.get(workspace.projectId) : null;
    const mdRoot = projConfig?.mdRoot ?? ".sovrel";
    const roadmapPath = projConfig?.roadmapPath ?? "docs/roadmap.md";
    const emptyInspected = {
      hasSovrelDir: false,
      hasProjectYaml: false,
      hasLegacyPmJson: false,
      hasIssuesDir: false,
      hasRoadmap: false,
      detectedGithubRepo: null,
    };
    const primaryRoot =
      verified && mapping?.hostRoot
        ? path.resolve(mapping.hostRoot)
        : isLocalEnabled && workspace.cwd.trim() && path.isAbsolute(workspace.cwd)
          ? path.resolve(workspace.cwd)
          : null;
    let inspected = primaryRoot
      ? inspectLocalWorkspaceRoot(primaryRoot, mdRoot, roadmapPath)
      : emptyInspected;

    if (isLocalEnabled && !inspected.detectedGithubRepo) {
      let detected =
        primaryRoot && workspace.cwd.trim() && path.isAbsolute(workspace.cwd)
          ? detectGitHubRepoInLocalDir(workspace.cwd)
          : null;
      if (!detected && workspace.cwd.trim() && path.isAbsolute(workspace.cwd)) {
        const wsKey = normalizeLocalPathKey(workspace.cwd);
        for (const tw of allTaskWorkspaces) {
          if (tw.hostId !== workspace.hostId) continue;
          if (normalizeLocalPathKey(tw.projectCwd) !== wsKey) continue;
          detected =
            detectGitHubRepoInLocalDir(tw.projectCwd) ??
            detectGitHubRepoInLocalDir(tw.worktreePath);
          if (detected) break;
        }
      }
      if (detected) {
        inspected = { ...inspected, detectedGithubRepo: detected };
      }
    }

    return {
      id: workspace.id,
      projectId: workspace.projectId,
      hostId: workspace.hostId,
      hostName: host?.config.name ?? workspace.hostId,
      hostKind: host?.config.kind ?? "unknown",
      cwd: workspace.cwd,
      label: path.basename(workspace.cwd.replace(/\\/g, "/")) || workspace.id,
      branch: workspace.branch,
      kind: workspace.kind,
      verified,
      ...inspected,
    };
  });

  const enrichedProjects: ManagedPmCatalogProject[] = projects.map((project) => {
    const storedConfig = storedConfigByProject.get(project.id) ?? null;
    const config = configByProject.get(project.id) ?? getOrDefaultProjectPmConfig(userId, project.id);
    const definitionWorkspaceId = getProjectDefinitionWorkspaceId(userId, project.id);
    const ws = enrichedWorkspaces.filter((entry) => entry.projectId === project.id);
    const detectedGithubRepo = ws.find((entry) => entry.detectedGithubRepo)?.detectedGithubRepo ?? null;
    const hasSovrelDocs = ws.some(
      (entry) =>
        entry.hasProjectYaml || entry.hasLegacyPmJson || entry.hasIssuesDir || entry.hasRoadmap,
    );
    return {
      id: project.id,
      name: project.name,
      mode: config.mode,
      syncGitHubBoard: Boolean(config.syncGitHubBoard),
      pmConfigured: storedConfig !== null,
      githubRepo: config.githubRepo,
      githubProjectNumber: config.githubProjectNumber,
      definitionWorkspaceId,
      workspaceCount: ws.length,
      detectedGithubRepo,
      hasSovrelDocs,
      workspaces: ws,
    };
  });

  const taskWorkspaces: ManagedPmCatalogTaskWorkspace[] = allTaskWorkspaces.map((tw) => ({
    id: tw.id,
    hostId: tw.hostId,
    projectCwd: tw.projectCwd,
    title: tw.title,
    branchName: tw.branchName,
    worktreePath: tw.worktreePath,
    sessionCount: tw.sessions.length,
  }));

  return {
    source: "managed-only",
    queriedGitHubApi: false,
    projects: enrichedProjects,
    workspaces: enrichedWorkspaces,
    taskWorkspaces,
  };
}

export function handlePmCatalogRequest(req: Request, res: Response): void {
  const userId = (req as AuthenticatedRequest).user!.id;
  res.setHeader("Cache-Control", "no-store");
  res.json(buildManagedPmCatalog(userId));
}
