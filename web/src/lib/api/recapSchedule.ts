import { request } from './core';
import type {
  RecapDocumentRecord,
  RecapDocumentStatus,
  RecapPeriodKind,
  RecapRunRecord,
  RecapRunStatus,
} from './recap';

export type RecapScheduleCadence = 'daily' | 'weekdays';
export type RecapScheduleTrigger = 'scheduled' | 'catch_up' | 'manual' | 'backfill';

export interface RecapScheduleRecord {
  userId: string;
  enabled: boolean;
  cadence: RecapScheduleCadence;
  hour: number;
  minute: number;
  timeZone: string;
  catchUpMissed: boolean;
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastPeriodKey: string | null;
  lastStatus: RecapRunStatus | null;
  weeklyEnabled?: boolean;
  weeklyWeekday?: number;
  weeklyHour?: number;
  weeklyMinute?: number;
  weeklyNextRunAt?: number | null;
  weeklyLastRunAt?: number | null;
  weeklyLastPeriodKey?: string | null;
  weeklyLastStatus?: RecapRunStatus | null;
  monthlyEnabled?: boolean;
  monthlyDay?: number;
  monthlyEndOfMonth?: boolean;
  monthlyHour?: number;
  monthlyMinute?: number;
  monthlyNextRunAt?: number | null;
  monthlyLastRunAt?: number | null;
  monthlyLastPeriodKey?: string | null;
  monthlyLastStatus?: RecapRunStatus | null;
  yearlyEnabled?: boolean;
  yearlyMonth?: number;
  yearlyDay?: number;
  yearlyHour?: number;
  yearlyMinute?: number;
  yearlyNextRunAt?: number | null;
  yearlyLastRunAt?: number | null;
  yearlyLastPeriodKey?: string | null;
  yearlyLastStatus?: RecapRunStatus | null;
  updatedAt: number;
}

export interface RecapScheduleClaimRecord {
  userId: string;
  periodKind: RecapPeriodKind;
  periodKey: string;
  status: RecapRunStatus;
  runId: string | null;
  trigger: RecapScheduleTrigger;
  claimedAt: number;
  finishedAt: number | null;
  error: string | null;
}

export interface UpdateRecapScheduleInput {
  enabled: boolean;
  cadence: RecapScheduleCadence;
  hour: number;
  minute: number;
  timeZone: string;
  catchUpMissed: boolean;
  weeklyEnabled?: boolean;
  weeklyWeekday?: number;
  weeklyHour?: number;
  weeklyMinute?: number;
  monthlyEnabled?: boolean;
  monthlyDay?: number;
  monthlyEndOfMonth?: boolean;
  monthlyHour?: number;
  monthlyMinute?: number;
  yearlyEnabled?: boolean;
  yearlyMonth?: number;
  yearlyDay?: number;
  yearlyHour?: number;
  yearlyMinute?: number;
}

export interface BackfillHostRef {
  hostId: string;
  hostName: string;
  previousStatus: 'offline' | 'error';
  reason?: string;
}

export interface BackfillCandidate {
  periodKind: RecapPeriodKind;
  periodKey: string;
  documentRevision: number;
  documentStatus: RecapDocumentStatus;
  missingHosts: BackfillHostRef[];
  recoveredHosts: BackfillHostRef[];
  updatedAt: number;
}

export interface BackfillRecapResponse {
  outcome: 'succeeded' | 'partial' | 'unknown';
  run: RecapRunRecord;
  document: RecapDocumentRecord | null;
  recoveredHostIds: string[];
  stillMissingHostIds: string[];
  cacheHits: number;
  cacheMisses: number;
  code?: string;
  error?: string;
}

export const recapScheduleApi = {
  getSchedule: () =>
    request<{ schedule: RecapScheduleRecord; claims: RecapScheduleClaimRecord[] }>('/recap/schedule'),
  saveSchedule: (input: Partial<UpdateRecapScheduleInput>) =>
    request<{ schedule: RecapScheduleRecord }>('/recap/schedule', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }),
  tickSchedule: () =>
    request<{ results: unknown[]; schedule: RecapScheduleRecord }>('/recap/schedule/tick', {
      method: 'POST',
    }),
  getBackfillCandidates: () =>
    request<{ candidates: BackfillCandidate[] }>('/recap/backfill/candidates'),
  backfillDocument: (periodKind: RecapPeriodKind, periodKey: string) =>
    request<BackfillRecapResponse>(
      `/recap/documents/${encodeURIComponent(periodKind)}/${encodeURIComponent(periodKey)}/backfill`,
      { method: 'POST' },
    ),
};
