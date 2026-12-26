import type {
  DeviceMutationResult,
  DevicePairingDescriptor,
  DevicePairingRequestsResponse,
  DeviceRegistryResponse,
  PairingScopeEntry,
} from './types';
import { jsonBody, request } from './core';

export const devicesApi = {
  async devicePairing(): Promise<DevicePairingDescriptor> {
    return request<DevicePairingDescriptor>('/auth/device-pairing');
  },

  async createDevicePairingIntent(
    requestedScope: readonly PairingScopeEntry[],
  ): Promise<DevicePairingDescriptor> {
    return request<DevicePairingDescriptor>(
      '/auth/device-pairing',
      jsonBody({ requestedScope }),
    );
  },

  async cancelDevicePairingIntent(): Promise<DevicePairingDescriptor & { ok: boolean; cancelled: boolean }> {
    return request<DevicePairingDescriptor & { ok: boolean; cancelled: boolean }>(
      '/auth/device-pairing',
      { method: 'DELETE' },
    );
  },

  async devicePairingRequests(): Promise<DevicePairingRequestsResponse> {
    return request<DevicePairingRequestsResponse>('/auth/device-pairing/requests');
  },

  async approveDevicePairingRequest(
    id: string,
    approvedScope: readonly PairingScopeEntry[],
  ): Promise<DeviceMutationResult> {
    return request<DeviceMutationResult>(
      `/auth/device-pairing/requests/${encodeURIComponent(id)}/approve`,
      jsonBody({ approvedScope }),
    );
  },

  async denyDevicePairingRequest(id: string): Promise<DeviceMutationResult> {
    return request<DeviceMutationResult>(
      `/auth/device-pairing/requests/${encodeURIComponent(id)}/deny`,
      { method: 'POST' },
    );
  },

  async devices(): Promise<DeviceRegistryResponse> {
    return request<DeviceRegistryResponse>('/auth/devices');
  },

  async revokeDevice(id: string): Promise<DeviceMutationResult> {
    return request<DeviceMutationResult>(
      `/auth/devices/${encodeURIComponent(id)}/revoke`,
      { method: 'POST' },
    );
  },
};
