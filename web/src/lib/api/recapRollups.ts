import { request } from './core';
import type { GenerateRecapResponse, RecapSettings } from './recap';

export type RecapViewPeriodKind = 'daily' | 'weekly' | 'monthly' | 'yearly';
export type RollupPeriodKind = 'weekly' | 'monthly' | 'yearly';
export type RollupMissingStrategy = 'disclose_gaps' | 'backfill_first';

export interface RollupGapReport {
  periodKind: RollupPeriodKind;
  periodKey: string;
  childKind: 'daily' | 'weekly' | 'monthly';
  timeZone: string;
  cutoverHour: number;
  todayDateKey: string;
  startDateKey: string;
  endDateKey: string;
  allChildren: string[];
  presentChildren: string[];
  missingChildren: string[];
  futureChildren: string[];
  elapsedMissingChildren: string[];
}

export interface GenerateRollupResponse extends GenerateRecapResponse {
  gaps?: RollupGapReport;
  backfilledChildren?: string[];
}

export const recapRollupApi = {
  getGaps: (periodKind: RollupPeriodKind, periodKey: string) =>
    request<{ gaps: RollupGapReport }>(
      `/recap/rollups/${encodeURIComponent(periodKind)}/${encodeURIComponent(periodKey)}/gaps`,
    ),
  generate: (
    periodKind: RollupPeriodKind,
    periodKey: string,
    missingStrategy: RollupMissingStrategy = 'disclose_gaps',
    overrides?: Partial<RecapSettings>,
  ) =>
    request<GenerateRollupResponse>('/recap/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        periodKind,
        periodKey,
        missingStrategy,
        ...(overrides ? { overrides } : {}),
      }),
    }),
};
