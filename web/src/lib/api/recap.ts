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

export type RecapPeriodKind = 'daily' | 'weekly' | 'monthly' | 'yearly' | 'custom';
export type RecapExecutorKind = 'cli-agent' | 'direct-model';
export type RecapCliProvider = 'codex' | 'claude-code' | 'agy';
export type RecapDocumentStatus = 'ready' | 'partial' | 'empty';
export type RecapRunStatus = 'running' | 'succeeded' | 'partial' | 'failed' | 'unknown';

export interface RecapDirectModelSettings {
  endpointId: string | null;
  microEndpointId?: string | null;
  microModel: string | null;
  synthesisEndpointId?: string | null;
  synthesisModel: string | null;
}

export interface RecapModelCallUsage {
  stage: 'micro' | 'synthesis';
  endpointId: string;
  model: string;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  durationMs: number;
}

export interface RecapExecutorUsage {
  endpointId: string | null;
  model: string | null;
  microModel: string | null;
  synthesisModel: string | null;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  durationMs: number;
  calls: RecapModelCallUsage[];
}

export interface RecapSettings {
  scope: RecapScopeConfig;
  timeZone: string;
  cutoverHour: number;
  executorKind: RecapExecutorKind;
  cliHostId: string | null;
  cliProvider: RecapCliProvider;
  cliModel: string | null;
  cliEffort: string | null;
  directModel?: RecapDirectModelSettings | null;
  promptTemplate: string;
  timeoutMs: number;
}

export interface RecapExecutorDescriptor {
  kind: RecapExecutorKind;
  hostId: string | null;
  provider: string;
  model: string | null;
  effort: string | null;
  readOnly: true;
  sessionId?: string | null;
  endpointId?: string | null;
  microModel?: string | null;
  synthesisModel?: string | null;
  usage?: RecapExecutorUsage | null;
}

export interface RecapCoverageSnapshot {
  windowStartIso: string;
  windowEndIso: string;
  durationHours: number;
  hostCoverage: RecapHostCoverage[];
  breakdown: RecapSourceBreakdown;
  warnings: string[];
  childPeriods?: string[];
  missingChildPeriods?: string[];
}

export interface RecapDocumentRecord {
  userId: string;
  periodKind: RecapPeriodKind;
  periodKey: string;
  timeZone: string;
  cutoverHour: number;
  scope: RecapScopeConfig;
  coverage: RecapCoverageSnapshot;
  executor: RecapExecutorDescriptor;
  generatedMarkdown: string;
  notesMarkdown: string;
  fullMarkdown: string;
  revision: number;
  status: RecapDocumentStatus;
  createdAt: number;
  updatedAt: number;
}

export interface RecapDiffLine {
  type: 'context' | 'add' | 'remove';
  text: string;
  oldLine?: number;
  newLine?: number;
}

export interface RecapLineDiff {
  lines: RecapDiffLine[];
  added: number;
  removed: number;
  truncated: boolean;
}

export interface RecapRevisionRecord {
  id: string;
  userId: string;
  periodKind: RecapPeriodKind;
  periodKey: string;
  revision: number;
  previousMarkdown: string;
  nextMarkdown: string;
  reason: string;
  executor: RecapExecutorDescriptor;
  coverage: RecapCoverageSnapshot;
  createdAt: number;
  diff: RecapLineDiff;
}

export interface RecapRunRecord {
  id: string;
  userId: string;
  periodKind: RecapPeriodKind;
  periodKey: string;
  status: RecapRunStatus;
  startedAt: number;
  finishedAt: number | null;
  error: string | null;
  sessionId: string | null;
  cacheHits: number;
  cacheMisses: number;
  usage?: RecapExecutorUsage | null;
}

export interface GenerateRecapResponse {
  outcome: 'succeeded' | 'partial' | 'unknown';
  run: RecapRunRecord;
  document: RecapDocumentRecord | null;
  mirrorStatus?: import('./recapMirror').MirrorSyncResult | null;
  code?: string;
  error?: string;
}

export const recapApi = {
  getSettings: () => request<{ settings: RecapSettings }>('/recap/settings'),
  saveSettings: (settings: Partial<RecapSettings>) =>
    request<{ settings: RecapSettings }>('/recap/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(settings),
    }),
  listDocuments: (periodKind: RecapPeriodKind = 'daily', limit = 90) =>
    request<{ documents: RecapDocumentRecord[] }>(
      `/recap/documents?periodKind=${encodeURIComponent(periodKind)}&limit=${limit}`,
    ),
  getDocument: (periodKind: RecapPeriodKind, periodKey: string) =>
    request<{ document: RecapDocumentRecord }>(
      `/recap/documents/${encodeURIComponent(periodKind)}/${encodeURIComponent(periodKey)}`,
    ),
  updateNotes: (periodKind: RecapPeriodKind, periodKey: string, notesMarkdown: string) =>
    request<{ document: RecapDocumentRecord }>(
      `/recap/documents/${encodeURIComponent(periodKind)}/${encodeURIComponent(periodKey)}/notes`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ notesMarkdown }),
      },
    ),
  listRevisions: (periodKind: RecapPeriodKind, periodKey: string, limit = 30) =>
    request<{ revisions: RecapRevisionRecord[] }>(
      `/recap/documents/${encodeURIComponent(periodKind)}/${encodeURIComponent(periodKey)}/revisions?limit=${limit}`,
    ),
  generateDaily: (periodKey: string, overrides?: Partial<RecapSettings>) =>
    request<GenerateRecapResponse>('/recap/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ periodKind: 'daily', periodKey, ...(overrides ? { overrides } : {}) }),
    }),
  listRuns: (periodKey?: string, limit = 30) => {
    const query = new URLSearchParams({ limit: String(limit) });
    if (periodKey) query.set('periodKey', periodKey);
    return request<{ runs: RecapRunRecord[] }>(`/recap/runs?${query.toString()}`);
  },
};
