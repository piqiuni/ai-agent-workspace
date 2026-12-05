import { jsonBody, request } from './core';
import type {
  CollabTimelineQueryParams,
  CollabTimelineResponse,
  PluginDeleteResponse,
  PluginInstallRequest,
  PluginInstallResponse,
  PluginsDiscoveryResponse,
  PluginValidateResponse,
} from './types/plugins';

function collabTimelinePath(query: CollabTimelineQueryParams = {}): string {
  const params = new URLSearchParams();
  if (query.source && query.source !== 'all') {
    params.set('source', query.source);
  }
  if (query.hostId) {
    params.set('hostId', query.hostId);
  }
  if (query.order) {
    params.set('order', query.order);
  }
  if (typeof query.limit === 'number' && Number.isFinite(query.limit)) {
    params.set('limit', String(Math.floor(query.limit)));
  }
  const qs = params.toString();
  return qs ? `/collab/timeline?${qs}` : '/collab/timeline';
}

/**
 * ADR 0025 & ADR 0027: Declarative local plugin manifest lifecycle client
 * (discovery, dry-run validation, controlled local install/uninstall) and the
 * strictly read-only human-led collaboration timeline.
 */
export const pluginsApi = {
  plugins: () => request<PluginsDiscoveryResponse>('/plugins'),
  validatePlugin: (manifest: unknown) =>
    request<PluginValidateResponse>('/plugins/validate', jsonBody({ manifest })),
  installPlugin: (payload: PluginInstallRequest) =>
    request<PluginInstallResponse>('/plugins/install', jsonBody(payload)),
  uninstallPlugin: (id: string) =>
    request<PluginDeleteResponse>(`/plugins/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  collabTimeline: (query: CollabTimelineQueryParams = {}) =>
    request<CollabTimelineResponse>(collabTimelinePath(query)),
};
