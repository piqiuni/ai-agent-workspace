import { request } from './core';
import type {
  DeviceStorageCleanupResponse,
  DeviceStorageReport,
  StoragePolicyExecuteResponse,
  StoragePolicyPreview,
  StorageRetentionPolicy,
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

  previewHostStoragePolicy: (
    hostId: string,
    policy: StorageRetentionPolicy,
  ): Promise<StoragePolicyPreview> =>
    request(`/hosts/${encodeURIComponent(hostId)}/storage/policy/preview`, {
      method: 'POST',
      body: JSON.stringify({ policy }),
    }),

  executeHostStoragePolicy: (
    hostId: string,
    policy: StorageRetentionPolicy,
    options?: { doubleConfirmed?: boolean },
  ): Promise<StoragePolicyExecuteResponse> =>
    request(`/hosts/${encodeURIComponent(hostId)}/storage/policy/execute`, {
      method: 'POST',
      body: JSON.stringify({
        policy,
        confirmed: true,
        ...(options?.doubleConfirmed ? { doubleConfirmed: true } : {}),
      }),
    }),
};
