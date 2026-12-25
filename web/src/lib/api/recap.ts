import { request } from './core';

export type RecapScopeMode = 'sovrel_only' | 'all_hosts';
export type SessionOrigin = 'sovrel' | 'external' | 'recap_self';
export type SessionSourceKind =
  | 'cli'
  | 'direct-model'
  | 'delegation'
  | 'schedule'
  | 'side_chat'
  | 'recap_self'
  | 'external';

export interface RecapScopeConfig {
  mode: RecapScopeMode;
  includeSovrelCli: boolean;
  includeDirectModels: boolean;
  includeMeetings: boolean;
  hostIds: string[] | null;
  providers: string[];
  excludeWorkspaceIds: string[];
  excludeHostIds: string[];
  excludeSideChats: boolean;
  excludeRecapSelf: boolean;
}

export const DEFAULT_RECAP_SCOPE: RecapScopeConfig = {
  mode: 'sovrel_only',
  includeSovrelCli: true,
  includeDirectModels: true,
  includeMeetings: true,
  hostIds: null,
  providers: [],
  excludeWorkspaceIds: [],
  excludeHostIds: [],
  excludeSideChats: true,
  excludeRecapSelf: true,
};

export interface RecapTimeWindow {
  dateKey: string;
  timeZone: string;
  cutoverHour: number;
  windowStartMs: number;
  windowEndMs: number;
  windowStartIso: string;
  windowEndIso: string;
  durationHours: number;
}

export type RecapHostCoverageStatus = 'collected' | 'offline' | 'error' | 'excluded';

export interface RecapHostCoverage {
  hostId: string;
  hostName: string;
  status: RecapHostCoverageStatus;
  sessionCount: number;
  approximateCount: number;
  error?: string;
  reason?: string;
}

export interface CollectedRecapTurn {
  id: string;
  startedAt: number | null;
  completedAt: number | null;
  timestampApproximate: boolean;
  items: Array<{
    role?: 'user' | 'assistant' | 'system' | 'tool';
    type: string;
    text?: string;
    name?: string;
    status?: string;
  }>;
}

export interface CollectedRecapSession {
  identityKey: string;
  sessionId: string;
  nativeId: string;
  hostId: string;
  hostName: string;
  provider: string;
  backend: string;
  origin: SessionOrigin;
  sourceKind: SessionSourceKind;
  title: string;
  preview: string | null;
  cwdLabel: string | null;
  workspaceId: string | null;
  updatedAt: number | null;
  turnCount: number;
  totalTurnsInSession: number;
  timestampApproximate: boolean;
  turns: CollectedRecapTurn[];
}

export interface CollectedRecapMeeting {
  id: string;
  title: string;
  status: string;
  sourceKind: string;
  durationMs: number;
  segmentCount: number;
  createdAt: number;
  updatedAt: number;
  summaryText: string | null;
  transcriptExcerpt: string | null;
}

export interface RecapSourceBreakdown {
  sovrelCli: number;
  directModels: number;
  meetings: number;
  externalSessions: number;
  totalSessions: number;
  totalItems: number;
  excludedRecapSelf: number;
  excludedSideChats: number;
  excludedByFilter: number;
  approximateCount: number;
}

export interface RecapCollectionPreview {
  window: RecapTimeWindow;
  scope: RecapScopeConfig;
  breakdown: RecapSourceBreakdown;
  hostCoverage: RecapHostCoverage[];
  sessions: CollectedRecapSession[];
  meetings: CollectedRecapMeeting[];
  warnings: string[];
}

export interface SessionProvenanceRecord {
  userId: string;
  identityKey: string;
  provider: string;
  hostId: string;
  nativeId: string;
  origin: SessionOrigin;
  sourceKind: SessionSourceKind;
  firstSeenAt: number;
  lastSovrelTouchAt: number | null;
  metadata: Record<string, unknown>;
}

export interface RecapProvenanceResponse {
  records: SessionProvenanceRecord[];
  backfill?: {
    scanned: number;
    inserted: number;
    updated: number;
    sources: Record<string, number>;
  };
}

export interface PreviewRecapCollectionInput {
  dateKey: string;
  timeZone: string;
  cutoverHour: number;
  scope: RecapScopeConfig;
}

export function previewRecapCollection(
  input: PreviewRecapCollectionInput,
): Promise<RecapCollectionPreview> {
  return request<RecapCollectionPreview>('/recap/collect/preview', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
}

export function listRecapProvenance(params?: {
  origin?: SessionOrigin;
  sourceKind?: SessionSourceKind;
  provider?: string;
  hostId?: string;
  limit?: number;
  backfill?: boolean;
}): Promise<RecapProvenanceResponse> {
  const query = new URLSearchParams();
  if (params?.origin) query.set('origin', params.origin);
  if (params?.sourceKind) query.set('sourceKind', params.sourceKind);
  if (params?.provider) query.set('provider', params.provider);
  if (params?.hostId) query.set('hostId', params.hostId);
  if (params?.limit) query.set('limit', String(params.limit));
  if (params?.backfill) query.set('backfill', 'true');
  const qs = query.toString();
  return request<RecapProvenanceResponse>(`/recap/provenance${qs ? `?${qs}` : ''}`);
}
