import type { Project } from '../../../../server/src/contracts.js';
import type {
  ArchivePreflightResult,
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

export type DiscoveredWorkspaceSource = 'codex' | 'claude' | 'agy' | 'paseo';

export interface DiscoveredWorkspace {
  cwd: string;
  name: string;
  sources: DiscoveredWorkspaceSource[];
  discoveryNotes: string[];
  existsOnDisk: boolean;
  alreadyRegistered: boolean;
  registeredWorkspaceId: string | null;
  logicalProjectId: string | null;
  state: 'new' | 'registered-unassigned' | 'imported';
}

export interface DiscoveredWorkspacesResponse {
  hostId: string;
  hostName: string;
  scannedAt: number;
  workspaces: DiscoveredWorkspace[];
  warnings: string[];
}

export const projectsApi = {
  async projects(hostId: string): Promise<{ projects: ProjectInfo[] }> {
    return request<{ projects: ProjectInfo[] }>(
      `/hosts/${encodeURIComponent(hostId)}/projects`,
    );
  },

  async discoveredWorkspaces(hostId: string): Promise<DiscoveredWorkspacesResponse> {
    return request<DiscoveredWorkspacesResponse>(
      `/hosts/${encodeURIComponent(hostId)}/discovered-workspaces`,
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

  async standaloneWorkspaces(params?: {
    hostId?: string;
    includeArchived?: boolean;
  }): Promise<{ workspaces: Workspace[] }> {
    const query = new URLSearchParams();
    if (params?.hostId) query.set('hostId', params.hostId);
    if (params?.includeArchived) query.set('includeArchived', '1');
    const qs = query.toString();
    return request<{ workspaces: Workspace[] }>(`/workspaces/standalone${qs ? `?${qs}` : ''}`);
  },

  async archivedWorkspaces(params?: { hostId?: string }): Promise<{ workspaces: Workspace[] }> {
    const query = new URLSearchParams();
    if (params?.hostId) query.set('hostId', params.hostId);
    const qs = query.toString();
    return request<{ workspaces: Workspace[] }>(`/workspaces/archived${qs ? `?${qs}` : ''}`);
  },

  async createStandaloneWorkspace(input: {
    hostId: string;
    cwd?: string;
    title?: string;
    pinned?: boolean;
  }): Promise<{ workspace: Workspace }> {
    return request<{ workspace: Workspace }>('/workspaces/standalone', jsonBody(input));
  },

  async updateWorkspaceLifecycle(
    id: string,
    patch: { pinned?: boolean; archived?: boolean; confirmArchive?: boolean },
  ): Promise<{ workspace: Workspace }> {
    return request<{ workspace: Workspace }>(`/workspaces/${encodeURIComponent(id)}/lifecycle`, {
      ...jsonBody(patch),
      method: 'PATCH',
    });
  },

  async archivePreflightWorkspace(id: string): Promise<{ preflight: ArchivePreflightResult }> {
    return request<{ preflight: ArchivePreflightResult }>(
      `/workspaces/${encodeURIComponent(id)}/archive-preflight`,
    );
  },

  async archivePreflightProject(id: string): Promise<{ preflight: ArchivePreflightResult }> {
    return request<{ preflight: ArchivePreflightResult }>(
      `/projects/${encodeURIComponent(id)}/archive-preflight`,
    );
  },

  async archivePreflightTaskWorkspace(id: string): Promise<{ preflight: ArchivePreflightResult }> {
    return request<{ preflight: ArchivePreflightResult }>(
      `/task-workspaces/${encodeURIComponent(id)}/archive-preflight`,
    );
  },
};
