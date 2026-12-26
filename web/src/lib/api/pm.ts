import { jsonBody, request } from './core';
import type { ProviderId } from './types/contracts';
import type { PmRunEvent, PmRunView } from './types/pmRuns';
import type {
  OwnerFileConflict,
  PhaseSummary,
  PmBootstrapFileEntry,
  PmBootstrapResult,
  PmCapabilities,
  PmDocEntry,
  PmMode,
  PmPromoteResult,
  PmSnapshotResult,
  PmStartWorkResult,
  ProjectPmConfig,
  ProjectPmConfigPatch,
  WorkItem,
  WorkItemBinding,
  WorkItemFilter,
  WorkItemInput,
  WorkItemPatch,
} from './types/pm';
import type {
  ProjectDefinitionSelection,
  ProjectDefinitionSourceConfirmResult,
  ProjectDefinitionSourcePreview,
} from './types/projectDefinition';

function pmBase(projectId: string): string {
  return `/projects/${encodeURIComponent(projectId)}/pm`;
}

export const pmApi = {
  pmRun: (projectId: string, runId: string): Promise<{ run: PmRunView; events: PmRunEvent[] }> =>
    request(`${pmBase(projectId)}/runs/${encodeURIComponent(runId)}`),
  pmRuns: (projectId: string, ref?: string): Promise<{ runs: PmRunView[] }> =>
    request(`${pmBase(projectId)}/runs${ref ? `?ref=${encodeURIComponent(ref)}` : ''}`),
  pmOpenDocumentIndex: (projectId: string, lease: string): Promise<unknown> =>
    request(`${pmBase(projectId)}/documents/index?lease=${encodeURIComponent(lease)}`),
  pmCloseDocumentIndex: (projectId: string, lease: string): Promise<unknown> =>
    request(`${pmBase(projectId)}/documents/index?lease=${encodeURIComponent(lease)}`, { method: 'DELETE' }),
  pmConfig: (projectId: string): Promise<{ config: ProjectPmConfig }> =>
    request(`${pmBase(projectId)}/config`),

  projectDefinitionSelection: (projectId: string): Promise<ProjectDefinitionSelection> =>
    request(`${pmBase(projectId)}/definition`),

  previewProjectDefinitionSource: (
    projectId: string,
    workspaceId: string,
    operationId: string,
  ): Promise<ProjectDefinitionSourcePreview> =>
    request(`${pmBase(projectId)}/definition/source/preview`,
      jsonBody({ workspaceId, operationId })),

  confirmProjectDefinitionSource: (
    projectId: string,
    workspaceId: string,
    previewDigest: string,
    operationId: string,
  ): Promise<ProjectDefinitionSourceConfirmResult> =>
    request(`${pmBase(projectId)}/definition/source/confirm`,
      jsonBody({ workspaceId, previewDigest, operationId })),

  updatePmConfig: (
    projectId: string,
    patch: ProjectPmConfigPatch,
  ): Promise<{ config: ProjectPmConfig }> =>
    request(`${pmBase(projectId)}/config`, {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),

  pmCapabilities: (projectId: string): Promise<{ capabilities: PmCapabilities }> =>
    request(`${pmBase(projectId)}/capabilities`),

  pmBoard: (
    projectId: string,
    filter: WorkItemFilter = {},
  ): Promise<{ items: WorkItem[]; conflicts: OwnerFileConflict[] }> => {
    const query = new URLSearchParams();
    if (filter.status) query.set('status', filter.status);
    if (filter.phase) query.set('phase', filter.phase);
    if (filter.type) query.set('type', filter.type);
    if (filter.search?.trim()) query.set('q', filter.search.trim());
    const suffix = query.size > 0 ? `?${query.toString()}` : '';
    return request(`${pmBase(projectId)}/board${suffix}`);
  },

  pmPhases: (projectId: string): Promise<{ phases: PhaseSummary[] }> =>
    request(`${pmBase(projectId)}/phases`),

  pmDocs: (projectId: string): Promise<{ docs: PmDocEntry[] }> =>
    request(`${pmBase(projectId)}/docs`),

  pmDocContent: (
    projectId: string,
    docPath: string,
  ): Promise<{ doc: { path: string; content: string; updatedAt: number } }> =>
    request(`${pmBase(projectId)}/docs/content?path=${encodeURIComponent(docPath)}`),

  createPmItem: (projectId: string, input: WorkItemInput): Promise<{ item: WorkItem }> =>
    request(`${pmBase(projectId)}/items`, jsonBody(input)),

  getPmItem: (
    projectId: string,
    ref: string,
  ): Promise<{ item: WorkItem; bindings: WorkItemBinding[] }> =>
    request(`${pmBase(projectId)}/items/${encodeURIComponent(ref)}`),

  updatePmItem: (
    projectId: string,
    ref: string,
    patch: WorkItemPatch,
  ): Promise<{ item: WorkItem }> =>
    request(`${pmBase(projectId)}/items/${encodeURIComponent(ref)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  appendPmComment: (
    projectId: string,
    ref: string,
    comment: string,
    revision: Pick<WorkItemPatch, 'expectedDigest' | 'expectedUpdatedAt'> = {},
  ): Promise<{ item: WorkItem }> =>
    request(`${pmBase(projectId)}/items/${encodeURIComponent(ref)}/comments`, jsonBody({ comment, ...revision })),

  pmWaveCheck: (
    projectId: string,
    refs: string[],
  ): Promise<{ items: WorkItem[]; conflicts: OwnerFileConflict[] }> =>
    request(`${pmBase(projectId)}/wave-check`, jsonBody({ refs })),

  pmBootstrap: (
    projectId: string,
    options: { mode?: PmMode; dryRun?: boolean; includeGitHubTemplates?: boolean } = {},
  ): Promise<{ result: PmBootstrapResult }> =>
    request(`${pmBase(projectId)}/bootstrap`, jsonBody(options)),

  pmSyncSkills: (
    projectId: string,
    options: {
      targets?: ('agents' | 'claude' | 'codex')[];
      dryRun?: boolean;
      overwrite?: boolean;
    } = {},
  ): Promise<{ files: PmBootstrapFileEntry[] }> =>
    request(`${pmBase(projectId)}/skills/sync`, jsonBody(options)),

  pmPrepareIntake: (
    projectId: string,
    input: {
      initialNotes?: string;
      hostId?: string;
      sessionId?: string;
      provider?: ProviderId;
    } = {},
  ): Promise<{ binding: WorkItemBinding; intakePrompt: string }> =>
    request(`${pmBase(projectId)}/intake`, jsonBody(input)),

  pmStartWork: (
    projectId: string,
    ref: string,
    input: {
      mode: 'primary' | 'worktree';
      operationId?: string;
      workspaceId?: string;
      baseBranch?: string;
      branchName?: string;
      provider?: ProviderId;
    },
  ): Promise<PmStartWorkResult> =>
    request(`${pmBase(projectId)}/items/${encodeURIComponent(ref)}/start-work`, jsonBody(input)),

  pmPromoteToGitHub: (
    projectId: string,
    options: {
      phase?: string | null;
      githubRepo?: string;
      githubProjectNumber?: number | null;
      dryRun?: boolean;
    } = {},
  ): Promise<{ result: PmPromoteResult }> =>
    request(`${pmBase(projectId)}/promote`, jsonBody(options)),

  pmExportSnapshot: (
    projectId: string,
    options: {
      phase?: string | null;
      writePath?: string;
      dryRun?: boolean;
    } = {},
  ): Promise<{ result: PmSnapshotResult }> =>
    request(`${pmBase(projectId)}/snapshot`, jsonBody(options)),

  pmTemplatesPreview: (
    projectId: string,
    input: { preset?: 'minimal' | 'extended'; templates?: string[] },
  ): Promise<{
    templates: string[];
    files: Array<{ template: string; path: string; action: 'would_create' | 'skipped_exists' | 'conflict'; code: string | null }>;
    previewDigest: string;
  }> => request(`${pmBase(projectId)}/templates/preview`, jsonBody(input)),

  pmTemplatesConfirm: (
    projectId: string,
    input: { preset?: 'minimal' | 'extended'; templates?: string[]; previewDigest: string },
  ): Promise<{
    files: Array<{ path: string; action: 'created' | 'skipped_exists' | 'failed'; code: string | null }>;
  }> => request(`${pmBase(projectId)}/templates/confirm`, jsonBody(input)),
};
