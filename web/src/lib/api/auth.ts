import type {
  AgentInfo,
  DevicePairingDescriptor,
  MeResponse,
  PairingScopeEntry,
  RemoteEntryDescriptor,
  SetupStatus,
  User,
  UsersResponse,
} from './types';
import { request, jsonBody } from './core';

export const authApi = {
  async me(): Promise<MeResponse> {
    return request<MeResponse>('/me');
  },

  async remoteEntry(): Promise<RemoteEntryDescriptor> {
    return request<RemoteEntryDescriptor>('/auth/remote-entry');
  },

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

  async setupStatus(): Promise<SetupStatus> {
    return request<SetupStatus>('/auth/setup-status');
  },

  async setup(username: string, password: string): Promise<MeResponse> {
    return request<MeResponse>('/auth/setup', jsonBody({ username, password }));
  },

  async login(username: string, password: string): Promise<MeResponse> {
    return request<MeResponse>('/auth/login', jsonBody({ username, password }));
  },

  async logout(): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>('/auth/logout', { method: 'POST' });
  },

  async users(): Promise<UsersResponse> {
    return request<UsersResponse>('/users');
  },

  async agents(): Promise<{ agents: AgentInfo[] }> {
    return request<{ agents: AgentInfo[] }>('/agents');
  },

  async createAgent(name: string): Promise<{ agent: { id: string; name: string }; token: string }> {
    return request<{ agent: { id: string; name: string }; token: string }>(
      '/agents',
      jsonBody({ name }),
    );
  },

  async deleteAgent(id: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/agents/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },

  async createUser(username: string, password: string, role?: string): Promise<{ user: User }> {
    return request<{ user: User }>('/users', jsonBody({ username, password, role }));
  },

  async deleteUser(id: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/users/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },

  async setUserPassword(id: string, password: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(
      `/users/${encodeURIComponent(id)}/password`,
      jsonBody({ password }),
    );
  },
};
