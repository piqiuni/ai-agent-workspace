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
