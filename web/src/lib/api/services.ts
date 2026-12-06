import type {
  ServiceInfo,
  ServiceStatusProbe,
} from './types';
import { request, jsonBody } from './core';

export const servicesApi = {
  async services(
    hostId: string,
    options?: { probe?: boolean },
  ): Promise<{ services: ServiceInfo[] }> {
    const query = options?.probe ? '?probe=1' : '';
    return request<{ services: ServiceInfo[] }>(
      `/hosts/${encodeURIComponent(hostId)}/services${query}`,
    );
  },

  async serviceStatus(
    hostId: string,
    serviceId: string,
  ): Promise<{ status: ServiceStatusProbe }> {
    return request<{ status: ServiceStatusProbe }>(
      `/hosts/${encodeURIComponent(hostId)}/services/${encodeURIComponent(serviceId)}/status`,
    );
  },

  async createService(hostId: string, port: number, label?: string): Promise<{ service: ServiceInfo }> {
    return request<{ service: ServiceInfo }>(
      `/hosts/${encodeURIComponent(hostId)}/services`,
      jsonBody({ port, label }),
    );
  },

  async deleteService(hostId: string, serviceId: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(
      `/hosts/${encodeURIComponent(hostId)}/services/${encodeURIComponent(serviceId)}`,
      { method: 'DELETE' },
    );
  },
};
