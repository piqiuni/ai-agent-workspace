import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { db } from "./db/core.js";
import { getHost, type HostRow } from "./db.js";
import { getTaskWorkspace, updateTaskWorkspace, type TaskWorkspaceRow } from "./db/taskWorkspaces.js";
import { GitInspectorError, inspectGitStatus } from "./git/inspector.js";
import {
  inspectSshGitStatus,
  listGitBranches,
  listGitWorktrees,
  removeGitWorktree,
  resolveAuthorizedSshGitCwd,
  type GitBranchEntry,
  type GitWorktreeEntry,
} from "./git/worktrees.js";
import { listAuthorizedGitRootsForHost, resolveAuthorizedGitCwd } from "./routes/git.js";
import { isHostDisabled } from "./hostDisabled.js";

// One local execution surface may be registered under several hosts/users.
// Serialize binding changes and session attachments across those aliases.
let localFence: Promise<unknown> = Promise.resolve();
const execFileAsync = promisify(execFile);
async function ignoredFiles(cwd: string): Promise<number> {
  const { stdout } = await execFileAsync("git", [
    "-C", cwd, "ls-files", "--others", "--ignored", "--exclude-standard", "-z",
  ], { timeout: 15_000, maxBuffer: 1024 * 1024, windowsHide: true });
  return stdout.split("\0").filter(Boolean).length;
}
export function withTaskWorkspaceFence<T>(operation: () => Promise<T> | T): Promise<T> {
  const result = localFence.then(operation);
  localFence = result.catch(() => undefined);
  return result;
}

function fail(code: string, message: string): never {
  throw new GitInspectorError(409, code, message);
}

function canonical(raw: string): string {
  const value = fs.realpathSync.native(path.resolve(raw));
  return process.platform === "win32" ? value.toLowerCase() : value;
}

export function assertWorktreeUnbound(target: string, exceptId?: string): void {
  const key = canonical(target);
  const rows = db.prepare(
    "SELECT id, user_id, host_id, worktree_path FROM task_workspaces WHERE worktree_path IS NOT NULL",
  ).all() as unknown as Array<{ id: string; user_id: string; host_id: string; worktree_path: string }>;
  for (const row of rows) {
    if (row.id === exceptId || getHost(row.user_id, row.host_id)?.config.kind !== "local") continue;
    let other: string;
    try { other = canonical(row.worktree_path); } catch { continue; }
    if (other === key) fail("worktree_bound", "Worktree is already bound to a task workspace");
  }
}

function localHost(userId: string, hostId: string): HostRow {
  const host = getHost(userId, hostId);
  if (!host) throw new GitInspectorError(404, "not_found", "Host not found");
  if (isHostDisabled(host.config)) fail("host_disabled", "Host is disabled");
  if (host.config.kind !== "local") fail("platform_unsupported", "Verified binding requires a local Host");
  return host;
}

export async function validateTaskWorktree(
  userId: string, hostId: string, projectCwd: string, target: string, exceptId?: string,
) {
  const host = localHost(userId, hostId);
  const authorized = await resolveAuthorizedGitCwd(userId, host, projectCwd);
  const result = await listGitWorktrees(host, authorized.cwd);
  const key = canonical(target);
  const entry = result.worktrees.find((item) => {
    try { return canonical(item.path) === key; } catch { return false; }
  });
  if (!entry || entry.isMain || entry.bare || entry.prunable || entry.locked) {
    fail("invalid_worktree", "Choose an available linked worktree in the same repository");
  }
  // Also query from the target: a replaced directory must not inherit stale registration.
  const targetList = await listGitWorktrees(host, entry.path);
  const main = result.worktrees.find(item => item.isMain);
  const targetMain = targetList.worktrees.find(item => item.isMain);
  if (!targetList.repoRoot || canonical(targetList.repoRoot) !== key ||
      !main || !targetMain || canonical(main.path) !== canonical(targetMain.path)) {
    fail("invalid_worktree", "Worktree repository does not match the project");
  }
  assertWorktreeUnbound(entry.path, exceptId);
  return { host, entry, cwd: authorized.cwd };
}

export async function assertInitialTaskWorktreeClean(target: string): Promise<void> {
  const status = await inspectGitStatus(target);
  if (status.totalChanged || await ignoredFiles(target)) {
    fail("worktree_not_clean", "Initial worktree contains uncommitted or ignored files");
  }
}

export interface TaskWorkspaceGitContext {
  state: "clean" | "dirty" | "unbound" | "unknown" | "unsupported";
  branch: string | null;
  path: string | null;
  changed: number | null;
  repoWorktrees?: GitWorktreeEntry[];
  branches?: GitBranchEntry[];
}

export async function taskWorkspaceGitContext(workspace: TaskWorkspaceRow): Promise<TaskWorkspaceGitContext> {
  const base = { branch: workspace.branchName, path: workspace.worktreePath, changed: null };
  const host = getHost(workspace.userId, workspace.hostId);
  if (!host) return { ...base, state: workspace.worktreePath ? "unknown" : "unbound" };
  if (host.config.kind === "ssh") {
    try {
      const authorizedRoots = listAuthorizedGitRootsForHost(workspace.userId, workspace.hostId);
      const sshProject = resolveAuthorizedSshGitCwd(workspace.projectCwd, authorizedRoots);
      const [wtRes, branches] = await Promise.all([
        listGitWorktrees(host, sshProject).catch(() => ({ repoRoot: null, worktrees: [] as GitWorktreeEntry[] })),
        listGitBranches(host, sshProject).catch(() => [] as GitBranchEntry[]),
      ]);
      const extras = { repoWorktrees: wtRes.worktrees, branches };
      if (!workspace.worktreePath) return { ...base, state: "unbound", ...extras };
      try {
        const sshWt = resolveAuthorizedSshGitCwd(workspace.worktreePath, authorizedRoots);
        const status = await inspectSshGitStatus(host, sshWt);
        return {
          branch: status.branch ?? workspace.branchName,
          path: sshWt,
          changed: status.totalChanged,
          state: status.totalChanged > 0 ? "dirty" : "clean",
          ...extras,
        };
      } catch {
        return { ...base, state: "unknown", ...extras };
      }
    } catch {
      return { ...base, state: "unsupported" };
    }
  }
  if (host.config.kind !== "local") {
    return { ...base, state: "unsupported" };
  }
  const loadLocalExtras = async () => {
    try {
      const authorized = await resolveAuthorizedGitCwd(workspace.userId, host, workspace.projectCwd);
      const [wtRes, branches] = await Promise.all([
        listGitWorktrees(host, authorized.cwd).catch(() => ({ repoRoot: null, worktrees: [] as GitWorktreeEntry[] })),
        listGitBranches(host, authorized.cwd).catch(() => [] as GitBranchEntry[]),
      ]);
      return { repoWorktrees: wtRes.worktrees, branches };
    } catch {
      return {};
    }
  };
  if (!workspace.worktreePath) {
    return { ...base, state: "unbound", ...(await loadLocalExtras()) };
  }
  try {
    const [{ entry }, extras] = await Promise.all([
      validateTaskWorktree(
        workspace.userId, workspace.hostId, workspace.projectCwd, workspace.worktreePath, workspace.id,
      ),
      loadLocalExtras(),
    ]);
    const status = await inspectGitStatus(entry.path);
    const changed = status.totalChanged + await ignoredFiles(entry.path);
    return { branch: status.branch ?? entry.branch, path: entry.path,
      changed, state: changed ? "dirty" : "clean", ...extras };
  } catch {
    return { ...base, state: "unknown", ...(await loadLocalExtras()) };
  }
}

async function requireClean(workspace: TaskWorkspaceRow): Promise<void> {
  if (!workspace.worktreePath) return;
  const context = await taskWorkspaceGitContext(workspace);
  if (context.state !== "clean") fail("worktree_not_clean", "Worktree must be verified clean before changing its binding");
}

export async function changeTaskWorktree(userId: string, id: string, input: {
  action: "bind" | "cleanup" | "unbind";
  worktreePath?: string;
  expectedPath: string | null;
  confirmed: boolean;
}) {
  return withTaskWorkspaceFence(async () => {
    const existing = getTaskWorkspace(userId, id);
    if (!existing) throw new GitInspectorError(404, "not_found", "Task workspace not found");
    localHost(userId, existing.hostId);
    if (!input.confirmed) fail("confirmation_required", "Explicit confirmation is required");
    if (existing.worktreePath !== input.expectedPath) fail("binding_conflict", "Worktree binding changed; refresh before continuing");
    if (existing.sessions.length) fail("workspace_busy", "Existing native sessions prevent changing or cleaning this binding");
    await requireClean(existing);
    if (input.action === "unbind") {
      return updateTaskWorkspace(userId, id, { worktreePath: null, branchName: null })!;
    }
    if (input.action === "cleanup") {
      if (!existing.worktreePath) fail("worktree_unbound", "Workspace has no bound worktree");
      const { host, cwd, entry } = await validateTaskWorktree(
        userId, existing.hostId, existing.projectCwd, existing.worktreePath, id,
      );
      // Git may remove ignored assets even without --force; check those explicitly.
      if (await ignoredFiles(entry.path)) fail("worktree_not_clean", "Worktree contains ignored assets");
      await removeGitWorktree(host, cwd, entry.path);
      return updateTaskWorkspace(userId, id, { worktreePath: null, branchName: null })!;
    }
    if (!input.worktreePath) fail("invalid_worktree", "Worktree path is required");
    const { entry } = await validateTaskWorktree(
      userId, existing.hostId, existing.projectCwd, input.worktreePath, id,
    );
    const status = await inspectGitStatus(entry.path);
    if (status.totalChanged || await ignoredFiles(entry.path)) fail("worktree_not_clean", "Target worktree has uncommitted or ignored files");
    // Fence protects session attach and metadata updates while Git commands await.
    const latest = getTaskWorkspace(userId, id);
    if (!latest || latest.sessions.length || latest.worktreePath !== existing.worktreePath) {
      fail("binding_conflict", "Workspace changed during validation");
    }
    return updateTaskWorkspace(userId, id, { worktreePath: entry.path, branchName: status.branch ?? entry.branch })!;
  });
}
