import { jsonBody, request } from './core';
import type { OkrDocument, OkrEvidence } from '../../../../server/src/pm/okr/types';
export type { OkrDocument, OkrEvidence, OkrKeyResult, MetricValue } from '../../../../server/src/pm/okr/types';

export interface ProjectOkrView {
  documents: OkrDocument[];
  diagnostics: string[];
}
export const pmOkrApi = {
  read(projectId: string): Promise<ProjectOkrView> {
    return request(`/projects/${encodeURIComponent(projectId)}/pm/okr`);
  },
  append(projectId: string, input: { path: string; expectedDigest: string; event: OkrEvidence }):
    Promise<{ document: OkrDocument; appended: boolean }> {
    return request(`/projects/${encodeURIComponent(projectId)}/pm/okr/evidence`, jsonBody(input));
  },
};
