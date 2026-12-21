import type { Project } from '../../../../server/src/contracts.js';
import type {
  LogicalProject,
  PathMapping,
  ProjectInfo,
  ProjectImportResult,
  ProjectImportWorkspaceInput,
  Workspace,
  WorkspaceDeleteImpact,
  WorkspaceDeletionRequest,
  WorkspaceDeletionResponse,
  WorkspaceInput,
  WorkspaceReadOnlyPreview,
} from './types';
import { request, jsonBody } from './core';

export const projectsApi = {
  async projects(hostId: string): Promise<{ projects: ProjectInfo[] }> {
    return request<{ projects: ProjectInfo[] }>(
      `/hosts/${encodeURIComponent(hostId)}/projects`,
    );
  },

  async logicalProjects(): Promise<{ projects: LogicalProject[] }> {
    return request<{ projects: LogicalProject[] }>('/projects');
  },

  async workspaces(): Promise<{ workspaces: Workspace[] }> {
    return request<{ workspaces: Workspace[] }>('/workspaces');
  },

  async previewWorkspace(id: string): Promise<{ preview: WorkspaceReadOnlyPreview }> {
    return request<{ preview: WorkspaceReadOnlyPreview }>(
      `/workspaces/${encodeURIComponent(id)}/preview`,
    );
  },

  async createProject(name: string): Promise<{ project: Project }> {
    return request<{ project: Project }>('/projects', jsonBody({ name }));
  },

  async importProjects(input: {
    targetProjectId: string | null;
    name?: string;
    workspaces: ProjectImportWorkspaceInput[];
  }): Promise<ProjectImportResult> {
    return request<ProjectImportResult>('/projects/import', jsonBody(input));
  },

  async updateProject(id: string, name: string): Promise<{ project: Project }> {
    return request<{ project: Project }>(`/projects/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
  },

  async deleteProject(id: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/projects/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  async createWorkspace(input: WorkspaceInput): Promise<{ workspace: Workspace }> {
    return request<{ workspace: Workspace }>('/workspaces', jsonBody(input));
  },

  async updateWorkspace(
    id: string,
    input: Partial<Pick<Workspace, 'projectId' | 'branch' | 'kind' | 'parentWorkspaceId'>>,
  ): Promise<{ workspace: Workspace }> {
    return request<{ workspace: Workspace }>(`/workspaces/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  },

  async verifyWorkspace(id: string): Promise<{
    workspace: Workspace;
    verification: PathMapping;
  }> {
    return request<{ workspace: Workspace; verification: PathMapping }>(
      `/workspaces/${encodeURIComponent(id)}/verify`,
      { method: 'POST' },
    );
  },

  async deleteWorkspace(id: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/workspaces/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  async workspaceDeleteImpact(id: string): Promise<{ impact: WorkspaceDeleteImpact }> {
    return request<{ impact: WorkspaceDeleteImpact }>(
      `/workspaces/${encodeURIComponent(id)}/delete-impact`,
    );
  },

  async resolveWorkspaceDeletion(
    id: string,
    input?: WorkspaceDeletionRequest,
  ): Promise<WorkspaceDeletionResponse> {
    return request<WorkspaceDeletionResponse>(`/workspaces/${encodeURIComponent(id)}`, {
      ...(input ? jsonBody(input) : {}),
      method: 'DELETE',
    });
  },
};
