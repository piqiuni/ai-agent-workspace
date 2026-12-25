import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { db } from "./db/core.js";
import { getHost, getProject, getWorkspace, listWorkspaces } from "./db.js";
import { getTaskWorkspace } from "./db/taskWorkspaces.js";
import { parsePorcelainV2Status } from "./git/diffParser.js";
import { turnLeaseCoordinator } from "./sessions/turnLease.js";

const execFileAsync = promisify(execFile);

const GIT_PREFLIGHT_TIMEOUT_MS = 6_000;
const GIT_PREFLIGHT_MAX_BUFFER = 4 * 1024 * 1024;

export type ArchivePreflightTargetType = "workspace" | "project" | "task-workspace";

export type ArchivePreflightWarningCode =
  | "uncommitted_changes"
  | "active_agents"
  | "git_status_unknown"
  | "worktree_bound";

export interface ArchivePreflightWarning {
  code: ArchivePreflightWarningCode;
  message: string;
  count?: number;
  workspaceId?: string;
}

export interface ArchivePreflightGitSummary {
  status: "clean" | "dirty" | "not_git_repo" | "unknown";
  isGitRepo: boolean;
  dirty: boolean;
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
  totalChanged: number;
  branch: string | null;
  error: string | null;
}

export interface ArchivePreflightActiveAgent {
  source: "turn_activity" | "turn_lease" | "delegation";
  hostId: string;
  sessionId: string;
  status: string;
  workspaceId: string | null;
}

export interface ArchivePreflightWorkspaceReport {
  workspaceId: string;
  hostId: string;
  cwd: string;
  git: ArchivePreflightGitSummary;
  activeAgents: ArchivePreflightActiveAgent[];
}

export interface ArchivePreflightResult {
  targetType: ArchivePreflightTargetType;
  targetId: string;
  safeToArchive: boolean;
  requiresConfirm: boolean;
  warnings: ArchivePreflightWarning[];
  git: ArchivePreflightGitSummary;
  activeAgents: ArchivePreflightActiveAgent[];
  workspaceReports: ArchivePreflightWorkspaceReport[];
  workspacesChecked: number;
  checkedAt: number;
}

export interface SafeGitArgsOptions {
  /** Pathspecs appended strictly after `--` to prevent flag injection. */
  paths?: readonly string[];
}

const FORBIDDEN_GIT_ARG_CHARS = /[\u0000-\u001f\u007f]/;

/**
 * Validates and builds argv for `execFile("git", ...)` without shell
 * interpolation. Rejects control characters and option-like pathspecs.
 */
export function safeGitArgs(
  subcommandArgs: readonly string[],
  options: SafeGitArgsOptions = {},
): string[] {
  const out: string[] = [];
  for (const arg of subcommandArgs) {
    if (typeof arg !== "string" || FORBIDDEN_GIT_ARG_CHARS.test(arg)) {
      throw new Error("Invalid git argument");
    }
    out.push(arg);
  }
  const paths = options.paths ?? [];
  if (paths.length > 0) {
    out.push("--");
    for (const rawPath of paths) {
      if (
        typeof rawPath !== "string" ||
        !rawPath.trim() ||
        FORBIDDEN_GIT_ARG_CHARS.test(rawPath) ||
        rawPath.startsWith("-")
      ) {
        throw new Error("Invalid git pathspec argument");
      }
      out.push(rawPath);
    }
  }
  return out;
}

export function buildSafeGitStatusArgs(cwd: string): string[] {
  const cleanDir = String(cwd ?? "").trim();
  if (!cleanDir || FORBIDDEN_GIT_ARG_CHARS.test(cleanDir)) {
    throw new Error("Invalid directory path for git status");
  }
  return safeGitArgs([
    "-C",
    cleanDir,
    "-c",
    "core.quotepath=false",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "safe.bareRepository=explicit",
    "--no-optional-locks",
    "status",
    "--porcelain=v2",
    "--branch",
    "--untracked-files=all",
  ]);
}

export type GitStatusRunner = (
  cwd: string,
  args: string[],
) => Promise<{ stdout: string; stderr: string }>;

const defaultGitStatusRunner: GitStatusRunner = async (cwd, args) => {
  const result = await execFileAsync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: GIT_PREFLIGHT_TIMEOUT_MS,
    maxBuffer: GIT_PREFLIGHT_MAX_BUFFER,
    windowsHide: true,
  });
  return {
    stdout: String(result.stdout ?? ""),
    stderr: String(result.stderr ?? ""),
  };
};

function cleanGitSummary(
  overrides: Partial<ArchivePreflightGitSummary> = {},
): ArchivePreflightGitSummary {
  return {
    status: "not_git_repo",
    isGitRepo: false,
    dirty: false,
    stagedCount: 0,
    unstagedCount: 0,
    untrackedCount: 0,
    totalChanged: 0,
    branch: null,
    error: null,
    ...overrides,
  };
}

export async function inspectDirectoryGitForPreflight(
  cwd: string,
  options: { hostKind?: string; runGit?: GitStatusRunner } = {},
): Promise<ArchivePreflightGitSummary> {
  if (options.hostKind && options.hostKind !== "local") {
    return cleanGitSummary({
      status: "unknown",
      error: "Remote host git status was not inspected during local preflight",
    });
  }

  const trimmed = String(cwd ?? "").trim();
  if (!trimmed || FORBIDDEN_GIT_ARG_CHARS.test(trimmed)) {
    return cleanGitSummary({
      status: "unknown",
      error: "Workspace directory path is invalid",
    });
  }

  const resolved = path.resolve(trimmed);
  let isDir = false;
  try {
    isDir = fs.statSync(resolved).isDirectory();
  } catch {
    return cleanGitSummary({
      status: "not_git_repo",
      error: null,
    });
  }
  if (!isDir) {
    return cleanGitSummary({
      status: "unknown",
      error: "Workspace path is not a directory",
    });
  }

  const runGit = options.runGit ?? defaultGitStatusRunner;
  let args: string[];
  try {
    args = buildSafeGitStatusArgs(resolved);
  } catch (error) {
    return cleanGitSummary({
      status: "unknown",
      error: error instanceof Error ? error.message : "Invalid git status arguments",
    });
  }

  try {
    const { stdout } = await runGit(resolved, args);
    const parsed = parsePorcelainV2Status(stdout, resolved);
    const stagedCount = parsed.staged.length;
    const unstagedCount = parsed.unstaged.length;
    const untrackedCount = parsed.untracked.length;
    const totalChanged = stagedCount + unstagedCount + untrackedCount;
    const dirty = totalChanged > 0;
    return {
      status: dirty ? "dirty" : "clean",
      isGitRepo: true,
      dirty,
      stagedCount,
      unstagedCount,
      untrackedCount,
      totalChanged,
      branch: parsed.branch,
      error: null,
    };
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { stderr?: string; stdout?: string };
    const detail = String(err.stderr || err.stdout || err.message || "").trim();
    if (/not a git repository/i.test(detail)) {
      return cleanGitSummary({ status: "not_git_repo", isGitRepo: false });
    }
    return cleanGitSummary({
      status: "unknown",
      error: detail.slice(0, 240) || "Unable to inspect git status",
    });
  }
}

interface ActiveAgentQueryTarget {
  workspaceId: string | null;
  hostId: string;
  cwd: string;
  sessionIds?: readonly string[];
  /** When true (project/workspace with no explicit session filter), check task-workspace links at matching cwd. */
  matchByCwd?: boolean;
}

function normalizeCwdKey(cwd: string): string {
  const norm = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
  return /^[A-Za-z]:\//.test(norm) || norm.startsWith("//") ? norm.toLowerCase() : norm;
}

function queryBoundSessionIdsForCwd(userId: string, hostId: string, cwd: string): string[] {
  try {
    const targetNorm = normalizeCwdKey(cwd);
    const rows = db
      .prepare(
        `SELECT tw.project_cwd, tw.worktree_path, s.session_id
         FROM task_workspace_sessions s
         JOIN task_workspaces tw ON tw.id = s.workspace_id
         WHERE tw.user_id = ? AND s.host_id = ?`,
      )
      .all(userId, hostId) as Array<{
      project_cwd: string;
      worktree_path: string | null;
      session_id: string;
    }>;
    const matched = new Set<string>();
    for (const row of rows) {
      const pNorm = normalizeCwdKey(row.project_cwd);
      const wNorm = row.worktree_path ? normalizeCwdKey(row.worktree_path) : null;
      if (pNorm === targetNorm || (wNorm !== null && wNorm === targetNorm)) {
        matched.add(row.session_id);
      }
    }
    return [...matched];
  } catch {
    return [];
  }
}

export function findActiveAgentsForTarget(
  userId: string,
  target: ActiveAgentQueryTarget,
): ArchivePreflightActiveAgent[] {
  const found: ArchivePreflightActiveAgent[] = [];
  const seen = new Set<string>();
  const push = (agent: ArchivePreflightActiveAgent) => {
    const key = `${agent.source}:${agent.hostId}:${agent.sessionId}`;
    if (seen.has(key)) return;
    seen.add(key);
    found.push(agent);
  };

  const sessionSet = new Set(target.sessionIds ?? []);
  if (target.matchByCwd && target.cwd) {
    for (const sid of queryBoundSessionIdsForCwd(userId, target.hostId, target.cwd)) {
      sessionSet.add(sid);
    }
  }

  // 1. In-memory active turn leases (Codex/AGY/Claude).
  for (const lease of turnLeaseCoordinator.listActiveLeases()) {
    const sep = lease.key.indexOf("\0");
    if (sep <= 0) continue;
    const leaseHostId = lease.key.slice(0, sep);
    const leaseSessionId = lease.key.slice(sep + 1);
    if (leaseHostId !== target.hostId) continue;
    // Fail closed on missing or cross-user lease ownership so active runs never leak across tenants.
    if (lease.owner.userId !== userId) continue;
    if (sessionSet.size > 0 && !sessionSet.has(leaseSessionId)) continue;
    if (sessionSet.size === 0 && !target.matchByCwd) continue;
    push({
      source: "turn_lease",
      hostId: leaseHostId,
      sessionId: leaseSessionId,
      status: "running",
      workspaceId: target.workspaceId,
    });
  }

  // 2. Persisted running turn_activity rows scoped strictly to userId + hostId + matching sessions.
  if (sessionSet.size > 0) {
    const ids = [...sessionSet];
    const placeholders = ids.map(() => "?").join(", ");
    const rows = db
      .prepare(
        `SELECT host_id, thread_id, status FROM turn_activity
         WHERE user_id = ? AND host_id = ? AND status = 'running'
           AND thread_id IN (${placeholders})`,
      )
      .all(userId, target.hostId, ...ids) as Array<{
      host_id: string;
      thread_id: string;
      status: string;
    }>;
    for (const row of rows) {
      push({
        source: "turn_activity",
        hostId: row.host_id,
        sessionId: row.thread_id,
        status: row.status,
        workspaceId: target.workspaceId,
      });
    }
  }

  // 3. Running or queued delegation runtime runs targeting this workspace_id.
  if (target.workspaceId) {
    const rows = db
      .prepare(
        `SELECT execution_id, host_id, state FROM delegation_runtime_runs
         WHERE user_id = ? AND workspace_id = ?
           AND state IN ('queued', 'dispatching', 'running', 'cancel_requested')`,
      )
      .all(userId, target.workspaceId) as Array<{
      execution_id: string;
      host_id: string;
      state: string;
    }>;
    for (const row of rows) {
      push({
        source: "delegation",
        hostId: row.host_id,
        sessionId: row.execution_id,
        status: row.state,
        workspaceId: target.workspaceId,
      });
    }
  }

  return found;
}

function aggregateGitSummaries(
  reports: readonly ArchivePreflightWorkspaceReport[],
): ArchivePreflightGitSummary {
  if (reports.length === 0) return cleanGitSummary();
  let isGitRepo = false;
  let stagedCount = 0;
  let unstagedCount = 0;
  let untrackedCount = 0;
  let hasUnknown = false;
  let firstError: string | null = null;
  let singleBranch: string | null = null;

  for (const report of reports) {
    if (report.git.isGitRepo) isGitRepo = true;
    stagedCount += report.git.stagedCount;
    unstagedCount += report.git.unstagedCount;
    untrackedCount += report.git.untrackedCount;
    if (report.git.status === "unknown") {
      hasUnknown = true;
      if (!firstError && report.git.error) firstError = report.git.error;
    }
    if (reports.length === 1) singleBranch = report.git.branch;
  }

  const totalChanged = stagedCount + unstagedCount + untrackedCount;
  const dirty = totalChanged > 0;
  const status: ArchivePreflightGitSummary["status"] = dirty
    ? "dirty"
    : hasUnknown
      ? "unknown"
      : isGitRepo
        ? "clean"
        : "not_git_repo";
  return {
    status,
    isGitRepo,
    dirty,
    stagedCount,
    unstagedCount,
    untrackedCount,
    totalChanged,
    branch: singleBranch,
    error: firstError,
  };
}

export interface RunArchivePreflightOptions {
  runGit?: GitStatusRunner;
  now?: number;
}

export async function runArchivePreflight(
  userId: string,
  targetType: ArchivePreflightTargetType,
  targetId: string,
  options: RunArchivePreflightOptions = {},
): Promise<ArchivePreflightResult | null> {
  const checkedAt = options.now ?? Date.now();
  const workspaceReports: ArchivePreflightWorkspaceReport[] = [];
  const warnings: ArchivePreflightWarning[] = [];

  if (targetType === "workspace") {
    const ws = getWorkspace(userId, targetId);
    if (!ws) return null;
    const host = getHost(userId, ws.hostId);
    const git = await inspectDirectoryGitForPreflight(ws.cwd, {
      hostKind: host?.config.kind,
      runGit: options.runGit,
    });
    const activeAgents = findActiveAgentsForTarget(userId, {
      workspaceId: ws.id,
      hostId: ws.hostId,
      cwd: ws.cwd,
      matchByCwd: true,
    });
    workspaceReports.push({ workspaceId: ws.id, hostId: ws.hostId, cwd: ws.cwd, git, activeAgents });
  } else if (targetType === "project") {
    const project = getProject(userId, targetId);
    if (!project) return null;
    const workspaces = listWorkspaces(userId, project.id);
    for (const ws of workspaces) {
      const host = getHost(userId, ws.hostId);
      const git = await inspectDirectoryGitForPreflight(ws.cwd, {
        hostKind: host?.config.kind,
        runGit: options.runGit,
      });
      const activeAgents = findActiveAgentsForTarget(userId, {
        workspaceId: ws.id,
        hostId: ws.hostId,
        cwd: ws.cwd,
        matchByCwd: true,
      });
      workspaceReports.push({ workspaceId: ws.id, hostId: ws.hostId, cwd: ws.cwd, git, activeAgents });
    }
  } else {
    const tw = getTaskWorkspace(userId, targetId);
    if (!tw) return null;
    const host = getHost(userId, tw.hostId);
    const cwd = tw.worktreePath || tw.projectCwd;
    const git = await inspectDirectoryGitForPreflight(cwd, {
      hostKind: host?.config.kind,
      runGit: options.runGit,
    });
    const activeAgents = findActiveAgentsForTarget(userId, {
      workspaceId: null,
      hostId: tw.hostId,
      cwd,
      sessionIds: tw.sessions.map((s) => s.sessionId),
      matchByCwd: false,
    });
    if (tw.worktreePath) {
      warnings.push({
        code: "worktree_bound",
        message: "A Git worktree is bound to this workspace; archiving keeps all files on disk.",
      });
    }
    workspaceReports.push({ workspaceId: tw.id, hostId: tw.hostId, cwd, git, activeAgents });
  }

  const allAgents = workspaceReports.flatMap((r) => r.activeAgents);
  const git = aggregateGitSummaries(workspaceReports);

  for (const report of workspaceReports) {
    if (report.git.dirty) {
      warnings.push({
        code: "uncommitted_changes",
        message: `Uncommitted Git changes detected (${report.git.totalChanged} file(s)).`,
        count: report.git.totalChanged,
        workspaceId: report.workspaceId,
      });
    } else if (report.git.status === "unknown") {
      warnings.push({
        code: "git_status_unknown",
        message: report.git.error || "Git status could not be verified before archiving.",
        workspaceId: report.workspaceId,
      });
    }
  }
  if (allAgents.length > 0) {
    warnings.push({
      code: "active_agents",
      message: `${allAgents.length} active agent run(s) are still running in this target.`,
      count: allAgents.length,
    });
  }

  const requiresConfirm =
    git.dirty || git.status === "unknown" || allAgents.length > 0 || warnings.length > 0;
  return {
    targetType,
    targetId,
    safeToArchive: !git.dirty && git.status !== "unknown" && allAgents.length === 0,
    requiresConfirm,
    warnings,
    git,
    activeAgents: allAgents,
    workspaceReports,
    workspacesChecked: workspaceReports.length,
    checkedAt,
  };
}
