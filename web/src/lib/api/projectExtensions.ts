import { jsonBody, request } from './core';
import type { ProjectExtensionsResponse } from '../projectExtensionRegistry';
import type { StoredPluginProjectGrant } from '../../../../server/src/db/pluginProjectGrants';

function path(projectId: string): string {
  return `/projects/${encodeURIComponent(projectId)}/pm/extensions`;
}
export const projectExtensionsApi = {
  list: (projectId: string) => request<ProjectExtensionsResponse>(path(projectId)),
  grant: (projectId: string, body: {
    pluginId: string; permissions: string[]; manifestDigest: string; operationId: string;
  }) => request<{ grant: StoredPluginProjectGrant }>(
    `${path(projectId)}/grants`, jsonBody(body)),
  revoke: (projectId: string, grantId: string, expectedRevision: number, operationId: string) =>
    request<{ grant: StoredPluginProjectGrant }>(
      `${path(projectId)}/grants/${encodeURIComponent(grantId)}/revoke`,
      jsonBody({ expectedRevision, operationId })),
};
