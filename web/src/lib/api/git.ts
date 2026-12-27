import type { Workspace } from './types';
import { jsonBody, request } from './core';

export type GitDiffScope = 'unstaged' | 'staged' | 'branch';

export interface GitChangedFile {
  path: string;
  status: string;
  origPath?: string;
}

export interface GitStatusResponse {
  isGitRepo: boolean;
  repoRoot: string | null;
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  staged: GitChangedFile[];
  unstaged: GitChangedFile[];
  untracked: GitChangedFile[];
  totalChanged: number;
}

export interface GitFileDiff {
  path: string;
  status: string;
  additions: number;
  deletions: number;
  binary: boolean;
  truncated: boolean;
  diff: string;
}

export interface GitDiffResponse {
  isGitRepo: boolean;
  scope: GitDiffScope;
  baseRef: string | null;
  files: GitFileDiff[];
  totalAdditions: number;
  totalDeletions: number;
  truncated: boolean;
}

export interface GitCommitSuggestionResponse {
  message: string;
  type: string;
  scope: string | null;
  summary: string;
  basedOn: 'staged' | 'working-tree';
  filesCount: number;
}

export interface GitCommitResponse {
  ok: true;
  sha: string;
  shortSha: string;
  branch: string;
  summary: string;
}

export interface GitPushResponse {
  ok: true;
  branch: string;
  remote: string;
  output: string;
}

export interface GitWorktreeResponse {
  worktreePath: string;
  branch: string;
  baseBranch: string;
  baseCommit: string;
  repoRoot: string;
  workspace: Workspace;
  hookResult?: {
    executed: boolean;
    ok: boolean;
    exitCode: number | null;
    stdout: string;
    stderr: string;
  };
}

export interface GitWorktreeSettings {
  branchPrefix: string;
  worktreeBaseDir: string;
  defaultBaseBranch: string;
  autoFetchOnOpen: boolean;
  autoPruneMerged: boolean;
  postCreateHook: string;
}

export interface GitWorktreeEntry {
  path: string;
  head: string | null;
  branch: string | null;
  dirty: boolean | null;
  bare: boolean;
  detached: boolean;
  locked: boolean;
  lockReason: string | null;
  prunable: boolean;
  pruneReason: string | null;
  isMain: boolean;
}

export interface GitWorktreeRepoGroup {
  repoRoot: string;
  worktrees: GitWorktreeEntry[];
  error?: string;
}

export interface GitWorktreesListResponse {
  repoRoot: string | null;
  worktrees: GitWorktreeEntry[];
  repos?: GitWorktreeRepoGroup[];
}

export interface GitWorktreeRemoveResponse {
  ok: true;
  worktreePath: string;
}

export interface GitWorktreePruneResponse {
  ok: true;
  output: string;
}

export const gitApi = {
  async gitStatus(hostId: string, cwd: string): Promise<GitStatusResponse> {
    const query = new URLSearchParams({ cwd });
    return request<GitStatusResponse>(
      `/hosts/${encodeURIComponent(hostId)}/git/status?${query}`,
    );
  },

  async gitDiff(
    hostId: string,
    cwd: string,
    scope: GitDiffScope,
    file?: string,
  ): Promise<GitDiffResponse> {
    const query = new URLSearchParams({ cwd, scope });
    if (file) query.set('file', file);
    return request<GitDiffResponse>(
      `/hosts/${encodeURIComponent(hostId)}/git/diff?${query}`,
    );
  },

  async gitSuggestCommitMessage(
    hostId: string,
    cwd: string,
  ): Promise<GitCommitSuggestionResponse> {
    return request<GitCommitSuggestionResponse>(
      `/hosts/${encodeURIComponent(hostId)}/git/commit-message`,
      jsonBody({ cwd }),
    );
  },

  async gitCommit(
    hostId: string,
    input: { cwd: string; message: string; stageAll?: boolean },
  ): Promise<GitCommitResponse> {
    return request<GitCommitResponse>(
      `/hosts/${encodeURIComponent(hostId)}/git/commit`,
      jsonBody(input),
    );
  },

  async gitPush(hostId: string, cwd: string): Promise<GitPushResponse> {
    return request<GitPushResponse>(
      `/hosts/${encodeURIComponent(hostId)}/git/push`,
      jsonBody({ cwd }),
    );
  },

  async gitCreateWorktree(
    hostId: string,
    input: { cwd: string; branchName?: string; baseBranch?: string },
  ): Promise<GitWorktreeResponse> {
    return request<GitWorktreeResponse>(
      `/hosts/${encodeURIComponent(hostId)}/git/worktree`,
      jsonBody(input),
    );
  },

  async gitWorktreeSettings(): Promise<{ settings: GitWorktreeSettings }> {
    return request<{ settings: GitWorktreeSettings }>('/settings/git-worktrees');
  },

  async updateGitWorktreeSettings(
    settings: Partial<GitWorktreeSettings>,
  ): Promise<{ settings: GitWorktreeSettings }> {
    return request<{ settings: GitWorktreeSettings }>('/settings/git-worktrees', {
      method: 'PUT',
      body: JSON.stringify(settings),
    });
  },

  async gitWorktrees(hostId: string, cwd?: string): Promise<GitWorktreesListResponse> {
    const clean = cwd?.trim();
    const qs = clean ? `?${new URLSearchParams({ cwd: clean })}` : '';
    return request<GitWorktreesListResponse>(
      `/hosts/${encodeURIComponent(hostId)}/git/worktrees${qs}`,
    );
  },

  async gitRemoveWorktree(
    hostId: string,
    input: { cwd: string; worktreePath: string; force?: boolean },
  ): Promise<GitWorktreeRemoveResponse> {
    return request<GitWorktreeRemoveResponse>(
      `/hosts/${encodeURIComponent(hostId)}/git/worktrees/remove`,
      jsonBody(input),
    );
  },

  async gitPruneWorktrees(
    hostId: string,
    cwd: string,
  ): Promise<GitWorktreePruneResponse> {
    return request<GitWorktreePruneResponse>(
      `/hosts/${encodeURIComponent(hostId)}/git/worktrees/prune`,
      jsonBody({ cwd }),
    );
  },
};
