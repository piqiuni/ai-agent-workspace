import { jsonBody, request } from './core';
import type {
  CollabTimelineQueryParams,
  CollabTimelineResponse,
  PluginControlResponse,
  PluginCreationPromptResponse,
  PluginDeleteResponse,
  PluginEnablementResponse,
  PluginInstallFromControlRequest,
  PluginInstallPreview,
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
  pluginControl: (projectId?: string) =>
    request<PluginControlResponse>(
      projectId ? `/plugins/control?projectId=${encodeURIComponent(projectId)}` : '/plugins/control',
    ),
  pluginControlPreferences: () =>
    request<PluginEnablementResponse>('/plugins/control/preferences'),
  pluginCreationPrompt: (entrySlot?: 'extensions' | 'collab') =>
    request<PluginCreationPromptResponse>(
      entrySlot
        ? `/plugins/control/prompt?entrySlot=${encodeURIComponent(entrySlot)}`
        : '/plugins/control/prompt',
    ),
  previewPluginInstall: (manifest: unknown) =>
    request<PluginInstallPreview>('/plugins/control/preview-install', jsonBody({ manifest })),
  installPluginFromControl: (payload: PluginInstallFromControlRequest) =>
    request<PluginInstallResponse>('/plugins/control/install', jsonBody(payload)),
  setPluginEnabled: (id: string, enabled: boolean) =>
    request<PluginEnablementResponse>(
      `/plugins/control/${encodeURIComponent(id)}/${enabled ? 'enable' : 'disable'}`,
      jsonBody({}),
    ),
  collabTimeline: (query: CollabTimelineQueryParams = {}) =>
    request<CollabTimelineResponse>(collabTimelinePath(query)),
};
