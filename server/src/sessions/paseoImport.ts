import crypto from "node:crypto";
import { parseJsonStripBom } from "../jsonBom.js";
import fs from "node:fs";
import path from "node:path";
import type { HostRow } from "../db.js";
import {
  findWorkspaceByCanonicalPath,
  getConversationState,
  getPathMappingForWorkspace,
  insertProject,
  insertWorkspaceIfMissing,
  listProjects,
  listWorkspaces,
  saveConversationState,
} from "../db.js";
import { inImmediateTransaction } from "../db/core.js";
import { conversationIdentityKey } from "../contracts.js";
import {
  listAllLocalPaseoSessions,
  resolveLocalPaseoDir,
  type LocalPaseoSessionSummary,
} from "./localPaseoSessions.js";
import { isWithinRootPath, nonEmptyStr } from "./localSessionUtils.js";
import { ensureLocalWorkspaceMappingVerified } from "../hostPathScope.js";
import { isMeaningfulPaseoTitle } from "./paseoMerge.js";
import { sanitizeTitleOrNull } from "./titleSanitize.js";
import { syncPaseoTaskWorkspacesFromSnapshot } from "./paseoTaskWorkspaceSync.js";
import {
  fetchRemotePaseoSnapshot,
  type RemoteRunnerFn,
} from "./remotePaseoSessions.js";
import { workspacePathIdentityKey } from "../workspacePathIdentity.js";

export {
  syncLocalPaseoTaskWorkspaces,
  syncPaseoTaskWorkspacesFromSnapshot,
} from "./paseoTaskWorkspaceSync.js";

export interface PaseoImportSnapshot {
  projects: readonly Record<string, unknown>[];
  workspaces: readonly Record<string, unknown>[];
  agents: readonly LocalPaseoSessionSummary[];
}

const MAX_PASEO_PROJECTS_JSON_BYTES = 4 * 1024 * 1024;

interface PaseoWorkspaceCandidate {
  cwd: string;
  projectName: string;
  branch: string | null;
}

function isArchivedField(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false;
  if (typeof value === "string") return value.trim().length > 0;
  return Boolean(value);
}

function readPaseoJsonRecords(paseoDir: string, relFile: string): Record<string, unknown>[] {
  try {
    const rootStat = fs.lstatSync(paseoDir);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return [];
    const rootReal = fs.realpathSync(paseoDir);
    const target = path.join(paseoDir, relFile);
    const fileStat = fs.lstatSync(target);
    if (
      fileStat.isSymbolicLink() ||
      !fileStat.isFile() ||
      fileStat.size <= 0 ||
      fileStat.size > MAX_PASEO_PROJECTS_JSON_BYTES
    ) {
      return [];
    }
    const realFile = fs.realpathSync(target);
    if (!isWithinRootPath(rootReal, realFile)) return [];
    const parsed = parseJsonStripBom(fs.readFileSync(realFile, "utf8"));
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object"
        ? (Array.isArray((parsed as Record<string, unknown>).projects)
            ? ((parsed as Record<string, unknown>).projects as unknown[])
            : Array.isArray((parsed as Record<string, unknown>).workspaces)
              ? ((parsed as Record<string, unknown>).workspaces as unknown[])
              : [])
        : [];
    return list.filter(
      (item): item is Record<string, unknown> =>
        Boolean(item && typeof item === "object" && !Array.isArray(item)),
    );
  } catch {
    return [];
  }
}

export interface PaseoImportedWorkspaceInfo {
  id: string;
  projectId: string | null;
  cwd: string;
  name: string;
}

export interface PaseoImportSummary {
  ok: true;
  hostId: string;
  scannedAgents: number;
  addedWorkspaces: number;
  skippedWorkspaces: number;
  syncedTitles: number;
  linkedSessions: number;
  importedTaskWorkspaces?: number;
  linkedTaskSessions?: number;
  workspaces: PaseoImportedWorkspaceInfo[];
}

function isAbsoluteHostPath(value: string): boolean {
  return value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]+\\[^\\]+/.test(value);
}

function normalizedHostPath(value: string): string {
  const normalized = value.replace(/\\/g, "/").replace(/\/+$/, "");
  return /^[A-Za-z]:\//.test(normalized) || normalized.startsWith("//")
    ? normalized.toLowerCase()
    : normalized;
}

function isBroadRootPath(value: string, homePath?: string | null): boolean {
  const normalized = value.replace(/\\/g, "/");
  if (normalized === "/") return true;
  if (/^[A-Za-z]:\/?$/.test(normalized)) return true;
  if (/^\/\/[^/]+\/[^/]+\/?$/.test(normalized)) return true;
  const comparable = normalizedHostPath(normalized);
  if (homePath && comparable === normalizedHostPath(homePath)) return true;
  return /^(?:\/home\/[^/]+|\/Users\/[^/]+|\/root|[A-Za-z]:\/Users\/[^/]+)\/?$/i.test(normalized);
}

function folderBasename(cwd: string): string {
  const name = cwd
    .replace(/\\/g, "/")
    .replace(/\/+$/, "")
    .split("/")
    .filter(Boolean)
    .at(-1);
  return (name || "Imported project").slice(0, 100);
}

/**
 * Strictly read-only migration from a Paseo snapshot (local disk or pre-fetched
 * remote SSH data) into Sovrel's workspaces & conversation custom titles.
 */
export function importPaseoSnapshotForHost(
  userId: string,
  host: HostRow,
  snapshot: PaseoImportSnapshot,
  options: { verifyExistsOnDisk?: boolean } = {},
): PaseoImportSummary {
  const agents = snapshot.agents.filter((agent) => !agent.archived && !agent.archivedAt);
  const verifyExists = host.config.kind === "local" && (options.verifyExistsOnDisk ?? true);

  const candidateCwds = new Map<string, PaseoWorkspaceCandidate>();
  const addCandidate = (
    rawCwd: string | null | undefined,
    preferredProjectName?: string | null,
    branch?: string | null,
  ): void => {
    const cwd = rawCwd?.trim() ?? "";
    if (!cwd || cwd.length > 2048 || cwd.includes("\0") || !isAbsoluteHostPath(cwd)) return;
    if (isBroadRootPath(cwd, host.config.homePath)) return;
    if (verifyExists) {
      try {
        if (!fs.statSync(cwd).isDirectory()) return;
      } catch {
        return;
      }
    }
    const key = workspacePathIdentityKey(host.id, cwd, host.config);
    const cleanName = preferredProjectName?.trim().slice(0, 100) || folderBasename(cwd);
    const cleanBranch = branch?.trim().slice(0, 120) || null;
    if (!candidateCwds.has(key)) {
      candidateCwds.set(key, { cwd, projectName: cleanName, branch: cleanBranch });
    }
  };

  // 1. Parse projects.json & workspaces.json (excluding archived entries).
  const archivedProjectIds = new Set<string>();
  const projectNameById = new Map<string, string>();
  for (const proj of snapshot.projects) {
    const projectId = nonEmptyStr(proj.projectId ?? proj.id);
    if (isArchivedField(proj.archivedAt)) {
      if (projectId) archivedProjectIds.add(projectId);
      continue;
    }
    const rootPath = nonEmptyStr(proj.rootPath ?? proj.cwd ?? proj.path);
    const displayName =
      nonEmptyStr(proj.customName) ??
      nonEmptyStr(proj.displayName) ??
      nonEmptyStr(proj.name);
    if (projectId && displayName) projectNameById.set(projectId, displayName);
    if (rootPath) addCandidate(rootPath, displayName, null);
  }

  for (const ws of snapshot.workspaces) {
    if (isArchivedField(ws.archivedAt)) continue;
    const projectId = nonEmptyStr(ws.projectId);
    if (projectId && archivedProjectIds.has(projectId)) continue;
    const cwd = nonEmptyStr(ws.cwd ?? ws.worktreeRoot ?? ws.rootPath ?? ws.path);
    if (!cwd) continue;
    const preferredName =
      (projectId ? projectNameById.get(projectId) : null) ??
      nonEmptyStr(ws.displayName) ??
      nonEmptyStr(ws.name);
    const branch = nonEmptyStr(ws.branch);
    addCandidate(cwd, preferredName, branch);
  }

  // 2. Merge unique valid candidate cwds from active Paseo agents (newest first).
  for (const agent of agents) {
    addCandidate(agent.cwd, null, null);
  }

  // Pick newest Paseo agent per underlying (provider, sessionId) for title sync.
  const newestByUnderlying = new Map<
    string,
    {
      provider: (typeof agents)[number]["underlyingProvider"];
      nativeId: string;
      title: string;
      updatedAt: number;
    }
  >();
  for (const agent of agents) {
    if (!agent.underlyingSessionId) continue;
    const key = `${agent.underlyingProvider}\0${agent.underlyingSessionId}`;
    const updatedAt = agent.updatedAt ?? 0;
    const prev = newestByUnderlying.get(key);
    if (!prev || updatedAt > prev.updatedAt) {
      newestByUnderlying.set(key, {
        provider: agent.underlyingProvider,
        nativeId: agent.underlyingSessionId,
        title: agent.title,
        updatedAt,
      });
    }
  }

  return inImmediateTransaction(() => {
    const existingWorkspaces = listWorkspaces(userId).filter((ws) => ws.hostId === host.id);
    const existingProjects = listProjects(userId);
    const projectByNameLower = new Map(
      existingProjects.map((project) => [project.name.trim().toLowerCase(), project]),
    );

    const added: PaseoImportedWorkspaceInfo[] = [];
    let skippedWorkspaces = 0;

    if (host.config.kind === "local") {
      for (const existingWorkspace of existingWorkspaces) {
        ensureLocalWorkspaceMappingVerified(userId, host, existingWorkspace);
      }
    }
    const existingByPath = new Set<string>();
    for (const existingWorkspace of existingWorkspaces) {
      existingByPath.add(
        workspacePathIdentityKey(host.id, existingWorkspace.cwd, host.config),
      );
      const mapping = getPathMappingForWorkspace(userId, existingWorkspace.id);
      if (mapping?.state === "verified" && mapping.hostRoot) {
        existingByPath.add(
          workspacePathIdentityKey(host.id, mapping.hostRoot, host.config),
        );
      }
    }

    for (const [normKey, candidate] of candidateCwds.entries()) {
      if (
        existingByPath.has(normKey) ||
        findWorkspaceByCanonicalPath(userId, host, candidate.cwd)
      ) {
        skippedWorkspaces += 1;
        continue;
      }
      const projectName = candidate.projectName;
      const nameKey = projectName.trim().toLowerCase();
      let project = projectByNameLower.get(nameKey);
      if (!project) {
        project = insertProject(userId, crypto.randomUUID(), projectName);
        projectByNameLower.set(nameKey, project);
      }
      const inserted = insertWorkspaceIfMissing({
        id: crypto.randomUUID(),
        userId,
        projectId: project.id,
        hostId: host.id,
        cwd: candidate.cwd,
        branch: candidate.branch,
        kind: "checkout",
        parentWorkspaceId: null,
      });
      if (!inserted.created) {
        skippedWorkspaces += 1;
        existingByPath.add(normKey);
        continue;
      }
      const workspace = inserted.workspace;
      if (host.config.kind === "local") {
        ensureLocalWorkspaceMappingVerified(userId, host, workspace);
      }
      existingByPath.add(normKey);
      added.push({
        id: workspace.id,
        projectId: workspace.projectId,
        cwd: workspace.cwd,
        name: project.name,
      });
    }

    let syncedTitles = 0;
    const linkedSessions = newestByUnderlying.size;

    for (const entry of newestByUnderlying.values()) {
      const cleanTitle = sanitizeTitleOrNull(entry.title, 140);
      if (!cleanTitle || !isMeaningfulPaseoTitle(cleanTitle)) continue;
      const identityKey = conversationIdentityKey({
        providerId: entry.provider,
        hostId: host.id,
        nativeId: entry.nativeId,
      });
      const current = getConversationState(userId, identityKey);
      if (current?.customTitle && current.customTitle.trim().length > 0) continue;
      saveConversationState({
        userId,
        conversationId: identityKey,
        provider: entry.provider,
        hostId: host.id,
        nativeId: entry.nativeId,
        customTitle: cleanTitle,
      });
      syncedTitles += 1;
    }

    const taskSync = syncPaseoTaskWorkspacesFromSnapshot(
      userId,
      host,
      {
        projects: snapshot.projects,
        workspaces: snapshot.workspaces,
        agents: snapshot.agents,
      },
      { verifyExistsOnDisk: verifyExists },
    );

    return {
      ok: true,
      hostId: host.id,
      scannedAgents: agents.length,
      addedWorkspaces: added.length,
      skippedWorkspaces,
      syncedTitles,
      linkedSessions,
      importedTaskWorkspaces: taskSync.importedTaskWorkspaces,
      linkedTaskSessions: taskSync.linkedTaskSessions,
      workspaces: added,
    };
  });
}

/**
 * Strictly read-only migration from local `~/.paseo/agents/*\/*.json`,
 * `~/.paseo/projects/projects.json`, and `~/.paseo/projects/workspaces.json`
 * into Sovrel's workspaces & conversation custom titles. Never writes or
 * modifies any file inside `~/.paseo`.
 */
export function importLocalPaseoForHost(
  userId: string,
  host: HostRow,
  options: { paseoDir?: string; verifyExistsOnDisk?: boolean } = {},
): PaseoImportSummary {
  const paseoDir = resolveLocalPaseoDir(options.paseoDir);
  const projects = readPaseoJsonRecords(paseoDir, path.join("projects", "projects.json"));
  const workspaces = readPaseoJsonRecords(paseoDir, path.join("projects", "workspaces.json"));
  const agents = listAllLocalPaseoSessions({ paseoDir, includeArchived: true });
  return importPaseoSnapshotForHost(
    userId,
    host,
    { projects, workspaces, agents },
    { verifyExistsOnDisk: options.verifyExistsOnDisk ?? true },
  );
}

/**
 * Strictly read-only migration from an SSH host's `~/.paseo` snapshot.
 */
export async function importRemotePaseoForHost(
  userId: string,
  host: HostRow,
  options: { runRemoteAsync?: RemoteRunnerFn; timeoutMs?: number } = {},
): Promise<PaseoImportSummary> {
  const snapshot = await fetchRemotePaseoSnapshot(host.config, {
    fresh: true,
    timeoutMs: options.timeoutMs,
    runRemoteAsync: options.runRemoteAsync,
  });
  return importPaseoSnapshotForHost(userId, host, snapshot, { verifyExistsOnDisk: false });
}
