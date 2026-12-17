import type { ProviderId } from '../../../../../server/src/contracts.js';

export type ScheduleKind = 'cron' | 'rrule' | 'interval';
export type ScheduledTaskSource = 'sovrel' | 'codex-import';
export type ScheduledTaskRunTrigger = 'cron' | 'manual';
export type ScheduledTaskRunStatus = 'running' | 'succeeded' | 'failed';

export interface ScheduledTaskRecord {
  id: string;
  userId: string;
  name: string;
  hostId: string;
  provider: ProviderId;
  cwd: string;
  prompt: string;
  model: string | null;
  effort: string | null;
  permission: string | null;
  scheduleKind: ScheduleKind;
  scheduleExpr: string;
  timezone: string;
  enabled: boolean;
  source: ScheduledTaskSource;
  sourceRef: string | null;
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastStatus: ScheduledTaskRunStatus | null;
  lastSessionId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ScheduledTaskRunRecord {
  id: string;
  scheduleId: string;
  userId: string;
  hostId: string;
  provider: ProviderId;
  trigger: ScheduledTaskRunTrigger;
  status: ScheduledTaskRunStatus;
  sessionId: string | null;
  turnId: string | null;
  summary: string | null;
  error: string | null;
  startedAt: number;
  finishedAt: number | null;
}

export interface CreateScheduledTaskRequest {
  name: string;
  hostId: string;
  provider: ProviderId;
  cwd?: string;
  prompt: string;
  model?: string | null;
  effort?: string | null;
  permission?: string | null;
  scheduleKind: ScheduleKind;
  scheduleExpr: string;
  timezone?: string;
  enabled?: boolean;
}

export interface UpdateScheduledTaskRequest {
  name?: string;
  hostId?: string;
  provider?: ProviderId;
  cwd?: string;
  prompt?: string;
  model?: string | null;
  effort?: string | null;
  permission?: string | null;
  scheduleKind?: ScheduleKind;
  scheduleExpr?: string;
  timezone?: string;
  enabled?: boolean;
}

export interface CodexAutomationCandidate {
  id: string;
  folderName: string;
  name: string;
  prompt: string;
  rrule: string;
  kind: string;
  status: string;
  model: string | null;
  effort: string | null;
  cwds: string[];
  targetThreadId: string | null;
  createdAt: number | null;
  updatedAt: number | null;
  alreadyImported: boolean;
  importedScheduleId: string | null;
  importedEnabled: boolean | null;
}

export interface CodexAutomationsDiscoveryResponse {
  hostId: string;
  previewVersion: string;
  items: CodexAutomationCandidate[];
}

export interface ImportCodexAutomationsResponse {
  hostId: string;
  imported: number;
  updated: number;
  skipped: number;
  items: Array<{
    automationId: string;
    action: 'created' | 'updated' | 'skipped';
    reason?: string;
    schedule: ScheduledTaskRecord | null;
  }>;
}

export interface TriggerScheduleResponse {
  schedule: ScheduledTaskRecord;
  run: ScheduledTaskRunRecord;
}
