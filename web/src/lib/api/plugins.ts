import { request } from './core';
import type {
  CollabTimelineQueryParams,
  CollabTimelineResponse,
  PluginsDiscoveryResponse,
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
 * ADR 0025: Strictly read-only client for local plugin manifest discovery and
 * the human-led multi-source collaboration timeline.
 */
export const pluginsApi = {
  plugins: () => request<PluginsDiscoveryResponse>('/plugins'),
  collabTimeline: (query: CollabTimelineQueryParams = {}) =>
    request<CollabTimelineResponse>(collabTimelinePath(query)),
};
