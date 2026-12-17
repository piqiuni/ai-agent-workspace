import { request } from './core';
import type {
  CodexAutomationsDiscoveryResponse,
  CreateScheduledTaskRequest,
  ImportCodexAutomationsResponse,
  ScheduledTaskRecord,
  ScheduledTaskRunRecord,
  TriggerScheduleResponse,
  UpdateScheduledTaskRequest,
} from './types/schedules';

export const schedulesApi = {
  schedules: (): Promise<{ schedules: ScheduledTaskRecord[]; total: number }> =>
    request('/schedules'),

  createSchedule: (
    body: CreateScheduledTaskRequest,
  ): Promise<{ schedule: ScheduledTaskRecord }> =>
    request('/schedules', { method: 'POST', body: JSON.stringify(body) }),

  updateSchedule: (
    id: string,
    body: UpdateScheduledTaskRequest,
  ): Promise<{ schedule: ScheduledTaskRecord }> =>
    request(`/schedules/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  deleteSchedule: (id: string): Promise<{ ok: true }> =>
    request(`/schedules/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  runScheduleNow: (id: string): Promise<TriggerScheduleResponse> =>
    request(`/schedules/${encodeURIComponent(id)}/run`, { method: 'POST' }),

  scheduleRuns: (
    id: string,
    limit = 50,
  ): Promise<{ runs: ScheduledTaskRunRecord[] }> =>
    request(`/schedules/${encodeURIComponent(id)}/runs?limit=${encodeURIComponent(String(limit))}`),

  codexAutomations: (hostId?: string): Promise<CodexAutomationsDiscoveryResponse> =>
    request(
      `/schedules/codex-automations${hostId ? `?hostId=${encodeURIComponent(hostId)}` : ''}`,
    ),

  importCodexAutomations: (body: {
    hostId: string;
    ids: string[];
    previewVersion: string;
    enabled?: boolean;
  }): Promise<ImportCodexAutomationsResponse> =>
    request('/schedules/codex-automations/import', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
};
