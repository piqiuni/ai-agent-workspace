import { request, jsonBody } from './core';

export interface ProjectContextCandidate {
  ref: string;
  projectId: string;
  kind: string;
  scope: 'personal' | 'project' | 'task' | 'experience';
  title: string;
  digest: string;
  href: string;
  excerpt: string;
  disabled: boolean;
  correction: string | null;
  revision: number;
}

export interface ProjectContextSelection {
  id: string;
  projectId: string;
  text: string;
  budget: number;
  truncated: boolean;
  expiresAt: number;
}

const base = (projectId: string) => `/projects/${encodeURIComponent(projectId)}/pm/context`;

export const projectContextApi = {
  sessionProject(hostId: string, sessionId: string) {
    return request<{ projectId: string | null }>(
      `/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(sessionId)}/project-context`,
    );
  },
  search(projectId: string, q: string, includeDisabled = false) {
    return request<{ candidates: ProjectContextCandidate[]; total: number; diagnostics: { clippedSources: number; limited: boolean; index?: string[] } }>(
      `${base(projectId)}/search?q=${encodeURIComponent(q)}&includeDisabled=${includeDisabled}`,
    );
  },
  preview(projectId: string, refs: string[], budget: number) {
    return request<{ selection: ProjectContextSelection }>(`${base(projectId)}/preview`, {
      method: 'POST', ...jsonBody({ refs, budget }),
    });
  },
  rebuild(projectId: string) {
    return request<{ sources: number; sourceWrites: number }>(`${base(projectId)}/rebuild`, { method: 'POST' });
  },
  update(projectId: string, candidate: ProjectContextCandidate, expectedRevision: number) {
    return request(`${base(projectId)}/candidates`, { method: 'PATCH', ...jsonBody({
      sourceRef: candidate.ref, sourceDigest: candidate.digest, disabled: candidate.disabled,
      scope: candidate.scope, correction: candidate.correction, expectedRevision,
    }) });
  },
};
