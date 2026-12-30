import { parseJsonStripBom } from "../jsonBom.js";
import fs from "node:fs";
import path from "node:path";
import type { ProviderId } from "../contracts.js";
import {
  getPathMappingForWorkspace,
  listWorkspaces,
  type HostRow,
} from "../db.js";
import { db, inImmediateTransaction } from "../db/core.js";
import {
  bindTaskWorkspaceSession,
  ensureTaskWorkspacesSchema,
  getTaskWorkspace,
  insertTaskWorkspaceIfMissing,
  listTaskWorkspaces,
  reconcileExternalTaskWorkspaceWorktree,
  syncExternalTaskWorkspaceArchive,
} from "../db/taskWorkspaces.js";
import {
  listAllLocalPaseoSessions,
  resolveLocalPaseoDir,
  type LocalPaseoSessionSummary,
} from "./localPaseoSessions.js";
import { isWithinRootPath, nonEmptyStr, parseEpochMs } from "./localSessionUtils.js";
import { diagnosticWorkspacePathIdentityKey } from "../workspacePathIdentity.js";

const MAX_PASEO_WORKSPACES_JSON_BYTES = 4 * 1024 * 1024;
const PASEO_TASK_WS_PREFIX = "paseo:";
const SAFE_PASEO_WS_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,127}$/;

export interface PaseoTaskWorkspaceSyncSummary {
  importedTaskWorkspaces: number;
  linkedTaskSessions: number;
}

export interface PaseoTaskWorkspaceSnapshot {
  projects?: readonly Record<string, unknown>[];
  workspaces: readonly Record<string, unknown>[];
  agents: readonly LocalPaseoSessionSummary[];
}

export interface SyncPaseoTaskWorkspaceOptions {
  /** When set, only sync task workspaces whose projectCwd matches an already-managed path. */
  allowedProjectCwds?: readonly string[];
  verifyExistsOnDisk?: boolean;
}

function isArchivedField(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false;
  if (typeof value === "string") return value.trim().length > 0;
  return Boolean(value);
}

function isAbsoluteHostPath(value: string): boolean {
  return value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]+\\[^\\]+/.test(value);
}

function folderBasename(cwd: string): string {
  const name = cwd
    .replace(/\\/g, "/")
    .replace(/\/+$/, "")
    .split("/")
    .filter(Boolean)
    .at(-1);
  return (name || "Workspace").slice(0, 100);
}

function readPaseoWorkspacesJson(paseoDir: string): Record<string, unknown>[] {
  try {
    const rootStat = fs.lstatSync(paseoDir);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return [];
    const rootReal = fs.realpathSync(paseoDir);
    const target = path.join(paseoDir, "projects", "workspaces.json");
    const fileStat = fs.lstatSync(target);
    if (
      fileStat.isSymbolicLink() ||
      !fileStat.isFile() ||
      fileStat.size <= 0 ||
      fileStat.size > MAX_PASEO_WORKSPACES_JSON_BYTES
    ) {
      return [];
    }
    const realFile = fs.realpathSync(target);
    if (!isWithinRootPath(rootReal, realFile)) return [];
    const parsed = parseJsonStripBom(fs.readFileSync(realFile, "utf8"));
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).workspaces)
        ? ((parsed as Record<string, unknown>).workspaces as unknown[])
        : [];
    return list.filter(
      (item): item is Record<string, unknown> =>
        Boolean(item && typeof item === "object" && !Array.isArray(item)),
    );
  } catch {
    return [];
  }
}

export function canonicalSessionIdForPaseoAgent(
  agent: Pick<LocalPaseoSessionSummary, "agentId" | "underlyingProvider" | "underlyingSessionId">,
): { sessionId: string; provider: ProviderId } {
  const provider = agent.underlyingProvider;
  if (agent.underlyingSessionId) {
    if (provider === "agy") {
      return { sessionId: `agy:${agent.underlyingSessionId}`, provider };
    }
    if (provider === "claude-code") {
      return { sessionId: `claude:${agent.underlyingSessionId}`, provider };
    }
    return { sessionId: agent.underlyingSessionId, provider };
  }
  return { sessionId: `paseo:${agent.agentId}`, provider };
}

export function taskWorkspaceIdForPaseo(
  paseoWorkspaceId: string,
  host?: Pick<HostRow, "id" | "config"> | null,
): string {
  if (host && host.config.kind === "ssh") {
    return `${PASEO_TASK_WS_PREFIX}${host.id}:${paseoWorkspaceId}`;
  }
  return `${PASEO_TASK_WS_PREFIX}${paseoWorkspaceId}`;
}

function normalizeComparableProjectCwd(raw: string, homePath?: string | null): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (homePath && (trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\"))) {
    const cleanHome = homePath.replace(/[\\/]+$/, "");
    return cleanHome + trimmed.slice(1);
  }
  return trimmed;
}

function tryLocalRealpath(rawPath: string | null | undefined): string | null {
  if (!rawPath) return null;
  try {
    return fs.realpathSync(rawPath);
  } catch {
    return null;
  }
}

function tryLocalIsMainRepo(dirPath: string | null | undefined): boolean | null {
  if (!dirPath) return null;
  const gitEntry = path.join(dirPath, ".git");
  try {
    const stat = fs.statSync(gitEntry);
    if (stat.isDirectory()) return true;
    if (stat.isFile()) {
      const head = fs.readFileSync(gitEntry, "utf8").slice(0, 512).trim();
      if (head.startsWith("gitdir:")) return false;
    }
  } catch {
    return null;
  }
  return null;
}

export interface ResolvedPaseoWorktreeBinding {
  projectCwd: string;
  worktreePath: string | null;
  branchName: string | null;
  worktreeIsMainAlias: boolean;
}

export function resolvePaseoWorktreeBinding(input: {
  raw: Record<string, unknown>;
  host: HostRow;
  cwd: string;
  mappedProjectRoot: string | null;
  mappedProjectRealRoot: string | null;
  isValidDir: (cwd: string | null) => cwd is string;
  pathKey: (cwd: string) => string;
}): ResolvedPaseoWorktreeBinding {
  const { raw, host, cwd, mappedProjectRoot, mappedProjectRealRoot, isValidDir, pathKey } = input;
  const isLocal = host.config.kind === "local";
  const rawMainRepo =
    nonEmptyStr(raw.mainRepoRoot ?? raw.repoRoot ?? raw.projectRoot) ?? mappedProjectRoot;
  const mainRepoRoot = rawMainRepo
    ? normalizeComparableProjectCwd(rawMainRepo, host.config.homePath)
    : null;
  const rawWorktreeRoot = nonEmptyStr(raw.worktreeRoot);
  const worktreeRoot = rawWorktreeRoot
    ? normalizeComparableProjectCwd(rawWorktreeRoot, host.config.homePath)
    : null;
  const projectCwd = mainRepoRoot && isValidDir(mainRepoRoot) ? mainRepoRoot : cwd;

  const realCwd = nonEmptyStr(raw._realCwd) ?? (isLocal ? tryLocalRealpath(cwd) : null);
  const realWt = nonEmptyStr(raw._realWorktreeRoot) ?? (isLocal ? tryLocalRealpath(worktreeRoot) : null);
  const realMain =
    nonEmptyStr(raw._realMainRepoRoot) ??
    mappedProjectRealRoot ??
    (isLocal ? tryLocalRealpath(mainRepoRoot) : null);
  const realProject = realMain ?? (projectCwd === cwd ? realCwd : isLocal ? tryLocalRealpath(projectCwd) : null);

  const canonicalKey = (p: string | null | undefined, realP: string | null | undefined): string | null => {
    const chosen = realP || p;
    return chosen ? pathKey(chosen) : null;
  };
  const projectKey = canonicalKey(projectCwd, realProject);
  const cwdKey = canonicalKey(cwd, realCwd);
  const wtKey = worktreeRoot ? canonicalKey(worktreeRoot, realWt) : null;

  const explicitMainFlag =
    typeof raw._worktreeIsMainRepo === "boolean" ? raw._worktreeIsMainRepo : null;
  const detectedMainFlag =
    explicitMainFlag ??
    (isLocal ? tryLocalIsMainRepo(realWt || worktreeRoot || realCwd || cwd) : null);

  const wtMatchesProject = Boolean(wtKey && projectKey && wtKey === projectKey);
  const cwdMatchesProject = Boolean(cwdKey && projectKey && cwdKey === projectKey);
  const worktreeIsMainAlias = Boolean(
    detectedMainFlag === true ||
      wtMatchesProject ||
      (!worktreeRoot && mainRepoRoot && cwdMatchesProject),
  );

  let worktreePath: string | null = null;
  if (!worktreeIsMainAlias) {
    if (worktreeRoot && isValidDir(worktreeRoot)) {
      worktreePath = worktreeRoot;
    } else if (mainRepoRoot && cwdKey && projectKey && cwdKey !== projectKey) {
      worktreePath = cwd;
    }
  }
  const branchName = nonEmptyStr(raw.branch);
  return { projectCwd, worktreePath, branchName, worktreeIsMainAlias };
}

/**
 * Resolves the managed + already-imported project CWDs allowed for automatic
 * incremental Paseo task-workspace sync on `host`. Returns `undefined` when
 * the host has zero managed workspaces yet (allowing initial discovery).
 */
export function resolveAllowedProjectCwdsForHost(
  userId: string,
  hostId: string,
  existingTaskWorkspaces = listTaskWorkspaces(userId, { hostId, includeArchived: true }),
): string[] | undefined {
  let managedCount = 0;
  const cwds = new Set<string>();
  const addCwd = (raw: string | null | undefined) => {
    const clean = typeof raw === "string" ? raw.trim() : "";
    if (clean) cwds.add(clean);
  };
  for (const ws of listWorkspaces(userId)) {
    if (ws.hostId !== hostId) continue;
    managedCount += 1;
    addCwd(ws.cwd);
    const mapping = getPathMappingForWorkspace(userId, ws.id);
    addCwd(mapping?.hostRoot);
  }
  for (const tw of existingTaskWorkspaces) {
    if (tw.hostId !== hostId) continue;
    addCwd(tw.projectCwd);
    addCwd(tw.worktreePath);
  }
  return managedCount === 0 || cwds.size === 0 ? undefined : [...cwds];
}

/**
 * Strictly read-only, non-destructive synchronization from a Paseo snapshot
 * (either local disk or pre-fetched remote SSH data) into Sovrel's
 * `task_workspaces` and `task_workspace_sessions` tables.
 *
 * Uses `paseo:<workspaceId>` for local hosts and `paseo:<hostId>:<workspaceId>`
 * for SSH hosts so IDs never collide across machines.
 * Note: `task_workspaces` enforces an intentional 1:1 subtask-to-worktree model
 * (single `branch_name` and `worktree_path` per subtask).
 */
export function syncPaseoTaskWorkspacesFromSnapshot(
  userId: string,
  host: HostRow,
  snapshot: PaseoTaskWorkspaceSnapshot,
  options: SyncPaseoTaskWorkspaceOptions = {},
): PaseoTaskWorkspaceSyncSummary {
  ensureTaskWorkspacesSchema();
  const rawProjects = snapshot.projects ?? [];
  const rawWorkspaces = snapshot.workspaces;
  const agents = snapshot.agents;
  const verifyExists = host.config.kind === "local" && (options.verifyExistsOnDisk ?? false);
  const pathKey = (cwd: string) =>
    diagnosticWorkspacePathIdentityKey(
      host.id,
      normalizeComparableProjectCwd(cwd, host.config.homePath),
      host.config,
    );
  const allowedKeys =
    options.allowedProjectCwds !== undefined
      ? new Set(options.allowedProjectCwds.map((cwd) => pathKey(cwd)))
      : null;

  if (allowedKeys && allowedKeys.size === 0) {
    return { importedTaskWorkspaces: 0, linkedTaskSessions: 0 };
  }

  const isAllowedProjectCwd = (projectCwd: string | null | undefined): boolean => {
    if (!allowedKeys) return true;
    if (!projectCwd || !projectCwd.trim()) return false;
    return allowedKeys.has(pathKey(projectCwd));
  };

  const projectRootById = new Map<string, string>();
  const projectRealRootById = new Map<string, string>();
  for (const proj of rawProjects) {
    const projectId = nonEmptyStr(proj.projectId ?? proj.id);
    const rawRoot = nonEmptyStr(proj.rootPath ?? proj.cwd ?? proj.path);
    const rootPath = rawRoot ? normalizeComparableProjectCwd(rawRoot, host.config.homePath) : null;
    const realRoot = nonEmptyStr(proj._realRootPath);
    if (projectId && rootPath) projectRootById.set(projectId, rootPath);
    if (projectId && realRoot) projectRealRootById.set(projectId, realRoot);
  }

  const isValidDir = (cwd: string | null): cwd is string => {
    if (!cwd || cwd.length > 2048 || cwd.includes("\0") || !isAbsoluteHostPath(cwd)) return false;
    if (!verifyExists) return true;
    try {
      return fs.statSync(cwd).isDirectory();
    } catch {
      return false;
    }
  };

  const agentsByPaseoWs = new Map<string, LocalPaseoSessionSummary[]>();
  for (const agent of agents) {
    const wsId = nonEmptyStr(agent.paseoWorkspaceId);
    if (!wsId || !SAFE_PASEO_WS_ID_RE.test(wsId)) continue;
    const list = agentsByPaseoWs.get(wsId) ?? [];
    list.push(agent);
    agentsByPaseoWs.set(wsId, list);
  }

  const runSync = (): PaseoTaskWorkspaceSyncSummary => {
    let importedTaskWorkspaces = 0;
    let linkedTaskSessions = 0;
    const knownWsIds = new Set<string>();

    for (const raw of rawWorkspaces) {
      const paseoWsId = nonEmptyStr(raw.workspaceId ?? raw.id);
      if (!paseoWsId || !SAFE_PASEO_WS_ID_RE.test(paseoWsId)) continue;
      const rawCwd = nonEmptyStr(raw.cwd ?? raw.worktreeRoot ?? raw.rootPath ?? raw.path);
      const cwd = rawCwd ? normalizeComparableProjectCwd(rawCwd, host.config.homePath) : null;
      if (!isValidDir(cwd)) continue;

      const rawProjectId = nonEmptyStr(raw.projectId);
      const mappedProjectRoot = rawProjectId ? projectRootById.get(rawProjectId) ?? null : null;
      const mappedProjectRealRoot = rawProjectId ? projectRealRootById.get(rawProjectId) ?? null : null;
      const rawWorktreeRoot = nonEmptyStr(raw.worktreeRoot);
      const worktreeRoot = rawWorktreeRoot
        ? normalizeComparableProjectCwd(rawWorktreeRoot, host.config.homePath)
        : null;
      const resolved = resolvePaseoWorktreeBinding({
        raw,
        host,
        cwd,
        mappedProjectRoot,
        mappedProjectRealRoot,
        isValidDir,
        pathKey,
      });
      const { projectCwd, worktreePath, branchName, worktreeIsMainAlias } = resolved;
      if (
        !isAllowedProjectCwd(projectCwd) &&
        !isAllowedProjectCwd(cwd) &&
        !isAllowedProjectCwd(worktreeRoot)
      ) {
        knownWsIds.add(paseoWsId);
        continue;
      }
      const boundAgents = agentsByPaseoWs.get(paseoWsId) ?? [];
      const fallbackAgentTitle = boundAgents.find((entry) => entry.title?.trim())?.title ?? null;
      const title =
        nonEmptyStr(raw.title) ??
        fallbackAgentTitle ??
        nonEmptyStr(raw.displayName) ??
        folderBasename(projectCwd);

      const createdAt = parseEpochMs(raw.createdAt) ?? Date.now();
      const updatedAt = parseEpochMs(raw.updatedAt) ?? createdAt;
      const allBoundArchived =
        boundAgents.length > 0 &&
        boundAgents.every(
          (entry) => entry.archived === true || isArchivedField(entry.archivedAt),
        );
      const archived =
        isArchivedField(raw.archivedAt) ||
        isArchivedField(raw.archived) ||
        String(raw.status ?? "").trim().toLowerCase() === "archived" ||
        allBoundArchived;
      const pinned = isArchivedField(raw.pinnedAt);
      const sovrelId = taskWorkspaceIdForPaseo(paseoWsId, host);
      knownWsIds.add(paseoWsId);

      const inserted = insertTaskWorkspaceIfMissing({
        id: sovrelId,
        userId,
        hostId: host.id,
        projectCwd,
        title,
        branchName,
        worktreePath,
        archived,
        pinned,
        createdAt,
        updatedAt,
      });
      if (inserted) {
        importedTaskWorkspaces += 1;
      } else {
        if (archived) syncExternalTaskWorkspaceArchive(userId, sovrelId, true);
        if (worktreeIsMainAlias) {
          const existing = getTaskWorkspace(userId, sovrelId);
          const storedKey = existing?.worktreePath ? pathKey(existing.worktreePath) : null;
          const realProject = nonEmptyStr(raw._realMainRepoRoot) ?? mappedProjectRealRoot ?? nonEmptyStr(raw._realCwd);
          const realWt = nonEmptyStr(raw._realWorktreeRoot);
          const aliasMatches =
            !storedKey ||
            storedKey === pathKey(projectCwd) ||
            (realProject ? storedKey === pathKey(realProject) : false) ||
            (realWt ? storedKey === pathKey(realWt) : false) ||
            (worktreeRoot ? storedKey === pathKey(worktreeRoot) : false);
          if (existing?.worktreePath && aliasMatches) {
            reconcileExternalTaskWorkspaceWorktree(userId, sovrelId, {
              worktreePath: null,
              branchName,
            });
          }
        }
      }

      const orderedAgents = boundAgents
        .filter((agent) => archived || (!agent.archived && !agent.archivedAt))
        .slice()
        .sort((left, right) => (left.createdAt ?? 0) - (right.createdAt ?? 0));
      orderedAgents.forEach((agent, index) => {
        const canonical = canonicalSessionIdForPaseoAgent(agent);
        const bound = bindTaskWorkspaceSession(userId, sovrelId, {
          hostId: host.id,
          sessionId: canonical.sessionId,
          provider: canonical.provider,
          sortOrder: index,
          addedAt: agent.createdAt ?? updatedAt,
        });
        if (bound) linkedTaskSessions += 1;
      });
    }

    // Also synthesize task workspaces referenced only by agent JSON files.
    for (const [paseoWsId, boundAgents] of agentsByPaseoWs.entries()) {
      if (knownWsIds.has(paseoWsId)) continue;
      const activeOrFirst = boundAgents.find((entry) => !entry.archived) ?? boundAgents[0];
      if (!activeOrFirst || !isValidDir(activeOrFirst.cwd)) continue;
      if (!isAllowedProjectCwd(activeOrFirst.cwd)) continue;
      const sovrelId = taskWorkspaceIdForPaseo(paseoWsId, host);
      const allArchived = boundAgents.every(
        (entry) => entry.archived === true || isArchivedField(entry.archivedAt),
      );
      const createdAt = Math.min(...boundAgents.map((entry) => entry.createdAt ?? Date.now()));
      const updatedAt = Math.max(...boundAgents.map((entry) => entry.updatedAt ?? createdAt));

      const inserted = insertTaskWorkspaceIfMissing({
        id: sovrelId,
        userId,
        hostId: host.id,
        projectCwd: activeOrFirst.cwd,
        title: activeOrFirst.title || folderBasename(activeOrFirst.cwd),
        archived: allArchived,
        createdAt,
        updatedAt,
      });
      if (inserted) importedTaskWorkspaces += 1;
      else if (allArchived) syncExternalTaskWorkspaceArchive(userId, sovrelId, true);

      boundAgents
        .filter((agent) => allArchived || (!agent.archived && !agent.archivedAt))
        .slice()
        .sort((left, right) => (left.createdAt ?? 0) - (right.createdAt ?? 0))
        .forEach((agent, index) => {
          const canonical = canonicalSessionIdForPaseoAgent(agent);
          const bound = bindTaskWorkspaceSession(userId, sovrelId, {
            hostId: host.id,
            sessionId: canonical.sessionId,
            provider: canonical.provider,
            sortOrder: index,
            addedAt: agent.createdAt ?? updatedAt,
          });
          if (bound) linkedTaskSessions += 1;
        });
    }

    return { importedTaskWorkspaces, linkedTaskSessions };
  };

  return db.isTransaction ? runSync() : inImmediateTransaction(runSync);
}

/**
 * Strictly read-only, non-destructive synchronization from local Paseo
 * `~/.paseo/projects/workspaces.json` and `~/.paseo/agents/*\/*.json` into
 * Sovrel's `task_workspaces` and `task_workspace_sessions` tables.
 */
export function syncLocalPaseoTaskWorkspaces(
  userId: string,
  host: HostRow,
  options: { paseoDir?: string; verifyExistsOnDisk?: boolean; allowedProjectCwds?: readonly string[] } = {},
): PaseoTaskWorkspaceSyncSummary {
  if (host.config.kind !== "local") {
    return { importedTaskWorkspaces: 0, linkedTaskSessions: 0 };
  }
  const paseoDir = resolveLocalPaseoDir(options.paseoDir);
  const workspaces = readPaseoWorkspacesJson(paseoDir);
  const agents = listAllLocalPaseoSessions({ paseoDir, includeArchived: true });
  return syncPaseoTaskWorkspacesFromSnapshot(
    userId,
    host,
    { workspaces, agents },
    {
      verifyExistsOnDisk: options.verifyExistsOnDisk,
      allowedProjectCwds: options.allowedProjectCwds,
    },
  );
}
