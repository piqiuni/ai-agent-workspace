import type { GitWorktreeEntry } from './git';
import type { ProviderId } from './types';
import { jsonBody, request } from './core';

export interface TaskWorkspaceSession {
  workspaceId: string;
  hostId: string;
  sessionId: string;
  provider: ProviderId;
  sortOrder: number;
  addedAt: number;
}

export interface TaskWorkspaceGitBranchEntry {
  name: string;
  current: boolean;
  worktreePath: string | null;
}

export interface TaskWorkspaceGitContext {
  state: 'clean' | 'dirty' | 'unbound' | 'unknown' | 'unsupported';
  branch: string | null;
  path: string | null;
  changed: number | null;
  repoWorktrees?: GitWorktreeEntry[];
  branches?: TaskWorkspaceGitBranchEntry[];
}

export interface TaskWorkspace {
  id: string;
  userId: string;
  hostId: string;
  projectCwd: string;
  title: string;
  branchName: string | null;
  worktreePath: string | null;
  tags: string[];
  archived: boolean;
  pinned: boolean;
  createdAt: number;
  updatedAt: number;
  sessions: TaskWorkspaceSession[];
}

export interface TaskWorkspacesResponse {
  taskWorkspaces: TaskWorkspace[];
}

export interface TaskWorkspaceResponse {
  taskWorkspace: TaskWorkspace;
}

export interface CreateTaskWorkspaceInput {
  hostId: string;
  projectCwd: string;
  title: string;
  branchName?: string | null;
  worktreePath?: string | null;
  tags?: string[];
  pinned?: boolean;
  initialSessions?: Array<{
    hostId?: string;
    sessionId: string;
    provider?: ProviderId;
  }>;
}

export interface UpdateTaskWorkspaceInput {
  title?: string;
  branchName?: string | null;
  worktreePath?: string | null;
  tags?: string[];
  archived?: boolean;
  pinned?: boolean;
}

export interface UpdateTaskWorkspaceSessionInput {
  action?: 'bind' | 'unbind';
  hostId?: string;
  sessionId: string;
  provider?: ProviderId;
  sortOrder?: number;
}

export interface OpenFolderResponse {
  ok: true;
  path: string;
}

export const taskWorkspacesApi = {
  async taskWorkspaceGitContext(id: string): Promise<{ gitContext: TaskWorkspaceGitContext }> {
    return request(`/task-workspaces/${encodeURIComponent(id)}/worktree`);
  },
  async changeTaskWorkspaceWorktree(id: string, input: {
    action: 'bind' | 'cleanup' | 'unbind'; worktreePath?: string;
    expectedPath: string | null; confirmed: boolean;
  }): Promise<TaskWorkspaceResponse> {
    return request(`/task-workspaces/${encodeURIComponent(id)}/worktree`, jsonBody(input));
  },
  async taskWorkspaces(params?: {
    hostId?: string;
    includeArchived?: boolean;
    syncPaseo?: boolean;
  }): Promise<TaskWorkspacesResponse> {
    const query = new URLSearchParams();
    if (params?.hostId) query.set('hostId', params.hostId);
    if (params?.includeArchived) query.set('includeArchived', '1');
    if (params?.syncPaseo === false) query.set('syncPaseo', '0');
    const qs = query.toString();
    return request<TaskWorkspacesResponse>(`/task-workspaces${qs ? `?${qs}` : ''}`);
  },

  async createTaskWorkspace(
    input: CreateTaskWorkspaceInput,
  ): Promise<TaskWorkspaceResponse> {
    return request<TaskWorkspaceResponse>('/task-workspaces', jsonBody(input));
  },

  async updateTaskWorkspace(
    id: string,
    patch: UpdateTaskWorkspaceInput,
  ): Promise<TaskWorkspaceResponse> {
    return request<TaskWorkspaceResponse>(
      `/task-workspaces/${encodeURIComponent(id)}`,
      { ...jsonBody(patch), method: 'PATCH' },
    );
  },

  async deleteTaskWorkspace(id: string): Promise<{ ok: true }> {
    return request<{ ok: true }>(`/task-workspaces/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  async updateTaskWorkspaceSession(
    id: string,
    input: UpdateTaskWorkspaceSessionInput,
  ): Promise<TaskWorkspaceResponse> {
    return request<TaskWorkspaceResponse>(
      `/task-workspaces/${encodeURIComponent(id)}/sessions`,
      jsonBody(input),
    );
  },

  async openTaskWorkspaceFolder(id: string): Promise<OpenFolderResponse> {
    return request<OpenFolderResponse>(
      `/task-workspaces/${encodeURIComponent(id)}/open-folder`,
      jsonBody({}),
    );
  },

  async openHostFolder(hostId: string, cwd: string): Promise<OpenFolderResponse> {
    return request<OpenFolderResponse>(
      '/task-workspaces/open-folder',
      jsonBody({ hostId, cwd }),
    );
  },
};
