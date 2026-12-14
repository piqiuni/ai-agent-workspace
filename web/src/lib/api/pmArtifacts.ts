import { jsonBody, request } from './core';
import type { ArtifactAcceptanceInput, ArtifactVersion, ArtifactAcceptanceEvent } from '../../../../server/src/pm/artifacts/types';

export type ArtifactRow = ArtifactVersion & {
  accepted: boolean;
  acceptanceEvents: ArtifactAcceptanceEvent[];
};
export interface ArtifactPreview {
  availability: 'available' | 'missing' | 'unverified' | 'stale';
  mode: 'text' | 'metadata';
  text: string | null;
  bytes: number | null;
}
const base = (projectId: string) => `/projects/${encodeURIComponent(projectId)}/pm/artifacts`;
export const artifactsApi = {
  receipt: (projectId: string, kind: string, operationId: string): Promise<{
    operation: { kind: string; requestDigest: string; receipt: unknown } | null;
  }> => request(`${base(projectId)}/operations/${encodeURIComponent(operationId)}?kind=${encodeURIComponent(kind)}`),
  list: (projectId: string): Promise<{ versions: ArtifactRow[] }> => request(base(projectId)),
  preview: (projectId: string, versionId: string): Promise<ArtifactPreview> =>
    request(`${base(projectId)}/versions/${encodeURIComponent(versionId)}/preview`),
  register: (projectId: string, input: {
    operationId: string; artifactId?: string; title: string;
    kind: ArtifactVersion['kind']; source: { workspaceId: string; relativePath: string } | { externalUrl: string };
    workItemRef?: string; runId?: string;
  }): Promise<{ version: ArtifactVersion }> =>
    request(base(projectId), { method: 'POST', ...jsonBody(input) }),
  acceptance: (projectId: string, input: ArtifactAcceptanceInput): Promise<{ event: ArtifactAcceptanceEvent }> =>
    request(`${base(projectId)}/acceptance`, { method: 'POST', ...jsonBody(input) }),
};
