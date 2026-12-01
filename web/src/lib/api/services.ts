import type {
  ServiceInfo,
} from './types';
import { request, jsonBody } from './core';

export const servicesApi = {
  async services(hostId: string): Promise<{ services: ServiceInfo[] }> {
    return request<{ services: ServiceInfo[] }>(
      `/hosts/${encodeURIComponent(hostId)}/services`,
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
