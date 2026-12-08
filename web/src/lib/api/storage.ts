import { request } from './core';
import type {
  DeviceStorageCleanupResponse,
  DeviceStorageReport,
} from './types/storage';

export const storageApi = {
  hostStorage: (hostId: string, refresh = false): Promise<DeviceStorageReport> =>
    request(
      `/hosts/${encodeURIComponent(hostId)}/storage${refresh ? '?refresh=1' : ''}`,
    ),

  cleanupHostStorage: (
    hostId: string,
    categoryIds: string[],
  ): Promise<DeviceStorageCleanupResponse> =>
    request(`/hosts/${encodeURIComponent(hostId)}/storage/cleanup`, {
      method: 'POST',
      body: JSON.stringify({ categoryIds }),
    }),
};
