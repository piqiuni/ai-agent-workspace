import type {
  ProviderCapabilitiesResponse,
  ProviderId,
  ProviderProbe,
} from './types';
import { request } from './core';

export const providersApi = {
  async providerCapabilities(hostId?: string): Promise<ProviderCapabilitiesResponse> {
    const query = hostId ? `?hostId=${encodeURIComponent(hostId)}` : '';
    return request<ProviderCapabilitiesResponse>(`/providers${query}`);
  },

  async probeProvider(
    hostId: string,
    provider: ProviderId,
    options: { force?: boolean } = {},
  ): Promise<ProviderProbe> {
    return request<ProviderProbe>(
      `/hosts/${encodeURIComponent(hostId)}/providers/${encodeURIComponent(provider)}/probe`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: options.force ?? true }),
      },
    );
  },
};
