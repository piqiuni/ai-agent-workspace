import { jsonBody, request } from '../../lib/api/core';
import type { MentionCitation } from '../../lib/api';
import type { MentionChipView } from '../../lib/mentions';
import type { Translator } from '../../i18n/store';
import '../../i18n/aggregateMentionCatalogs';

export type AggregateMentionKind = 'host' | 'date' | 'recap';
export type AggregatePeriodKind = 'daily' | 'weekly' | 'monthly' | 'yearly' | 'custom';

export interface AggregateCitationMeta {
  kind: AggregateMentionKind;
  ref: string;
  token: string;
  label: string;
  periodKind?: AggregatePeriodKind;
  periodKey?: string;
  timeZone?: string;
  cutoverHour?: number;
  sourceKind?: 'host_sessions' | 'saved_recap' | 'collected_window';
  sourceCount?: number;
  approximate?: boolean;
}

export type AggregateMentionCitation = MentionCitation & {
  aggregate?: AggregateCitationMeta;
};

export interface AggregateMentionCandidate {
  key: string;
  kind: AggregateMentionKind;
  ref: string;
  token: string;
  label: string;
  detail: string;
  hostId?: string;
  hostName?: string;
  periodKind?: AggregatePeriodKind;
  periodKey?: string;
  status?: string;
  revision?: number;
  hasSavedRecap?: boolean;
  timeZone?: string;
  updatedAt?: number | null;
}

export interface AggregateMentionIndexResponse {
  candidates: AggregateMentionCandidate[];
  timeZone: string;
  cutoverHour: number;
  todayDateKey: string;
}

export interface AggregateMentionResolveInput {
  kind: AggregateMentionKind;
  ref: string;
  timeZone?: string;
  cutoverHour?: number;
}

export interface PendingChatCitation {
  identityKey: string;
  hostName: string | null;
  citation: MentionCitation;
}

export const NAVIGATE_ACTIVITY_EVENT = 'sovrel:navigate-activity';
const MAX_PENDING_HANDOFF_CITATIONS = 4;
const AGGREGATE_TOKEN_RE = /^@(?:today|host:[^\s@]+|date:\d{4}-\d{2}-\d{2}|recap:[^\s@]+)$/i;
const EXACT_DATE_QUERY_RE = /^date:(\d{4}-\d{2}-\d{2})$/i;

export function isAggregateMentionToken(token: string): boolean {
  return AGGREGATE_TOKEN_RE.test(token.trim());
}

function isValidCalendarDate(dateKey: string): boolean {
  const ms = Date.parse(`${dateKey}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === dateKey;
}

export function listAggregateMentions(
  params: { query?: string; kind?: AggregateMentionKind; limit?: number } = {},
): Promise<AggregateMentionIndexResponse> {
  const qs = new URLSearchParams();
  if (params.query?.trim()) qs.set('q', params.query.trim());
  if (params.kind) qs.set('kind', params.kind);
  if (params.limit !== undefined) qs.set('limit', String(params.limit));
  const suffix = qs.toString();
  return request<AggregateMentionIndexResponse>(
    `/sessions/mentions/aggregates${suffix ? `?${suffix}` : ''}`,
  );
}

export function resolveAggregateMention(
  input: AggregateMentionResolveInput,
): Promise<{ citation: AggregateMentionCitation }> {
  return request<{ citation: AggregateMentionCitation }>('/sessions/mentions/aggregates/resolve', {
    method: 'POST',
    ...jsonBody(input),
  });
}

function localizePeriodKind(kind: string | undefined, t?: Translator['t']): string {
  if (!t) return kind || 'daily';
  if (kind === 'weekly') return t('composer.aggregate.periodKind.weekly');
  if (kind === 'monthly') return t('composer.aggregate.periodKind.monthly');
  if (kind === 'yearly') return t('composer.aggregate.periodKind.yearly');
  if (kind === 'custom') return t('composer.aggregate.periodKind.custom');
  return t('composer.aggregate.periodKind.daily');
}

function localizeStatus(status: string | undefined, t?: Translator['t']): string {
  if (!t) return status || 'ready';
  if (status === 'partial') return t('composer.aggregate.status.partial');
  if (status === 'empty') return t('composer.aggregate.status.empty');
  return t('composer.aggregate.status.ready');
}

export function formatAggregateCandidateDetail(
  candidate: AggregateMentionCandidate,
  t?: Translator['t'],
): string {
  if (!t) return candidate.detail;
  if (candidate.kind === 'host') {
    return t('composer.aggregate.hostDetail', { kind: candidate.detail || 'host' });
  }
  if (candidate.kind === 'date') {
    const dk = candidate.periodKey || candidate.ref;
    return candidate.hasSavedRecap
      ? t('composer.aggregate.dateSavedRecap', { date: dk })
      : t('composer.aggregate.dateFallback', { tz: candidate.timeZone || 'UTC' });
  }
  return t('composer.aggregate.recapDetail', {
    periodKind: localizePeriodKind(candidate.periodKind, t),
    status: localizeStatus(candidate.status, t),
    rev: candidate.revision ?? 1,
  });
}

export function aggregateKindLabel(kind: AggregateMentionKind, t?: Translator['t']): string {
  if (!t) return kind;
  if (kind === 'host') return t('composer.aggregate.kind.host');
  if (kind === 'date') return t('composer.aggregate.kind.date');
  return t('composer.aggregate.kind.recap');
}

export function buildAggregateMentionCandidates({
  query,
  remoteCandidates = [],
  todayDateKey,
  timeZone = 'UTC',
  t,
}: {
  query: string;
  remoteCandidates?: readonly AggregateMentionCandidate[];
  todayDateKey?: string;
  timeZone?: string;
  t?: Translator['t'];
}): AggregateMentionCandidate[] {
  const needle = query.trim().toLowerCase();
  const prefixMatch = /^@?(host|date|recap|today):?(.*)$/i.exec(needle);
  const subNeedle = prefixMatch ? (prefixMatch[2] ?? '').trim() : needle;
  const matches = (candidate: AggregateMentionCandidate) => {
    if (!needle) return true;
    const hay = [
      candidate.label,
      candidate.token,
      candidate.ref,
      candidate.detail,
      candidate.kind,
      candidate.hostName ?? '',
      candidate.periodKind ?? '',
      candidate.periodKey ?? '',
    ]
      .join(' ')
      .toLowerCase();
    if (hay.includes(needle)) return true;
    if (prefixMatch) {
      const pKind = prefixMatch[1]!.toLowerCase();
      if (pKind === 'today') return candidate.kind === 'date' && hay.includes('today');
      if (pKind === candidate.kind) return !subNeedle || hay.includes(subNeedle);
    }
    return false;
  };

  const out: AggregateMentionCandidate[] = [];
  const seenKeys = new Set<string>();
  const push = (candidate: AggregateMentionCandidate) => {
    if (seenKeys.has(candidate.key) || !matches(candidate)) return;
    seenKeys.add(candidate.key);
    out.push({ ...candidate, detail: formatAggregateCandidateDetail(candidate, t) });
  };

  for (const item of remoteCandidates) push(item);

  const fallbackToday = todayDateKey || new Date().toISOString().slice(0, 10);
  if (!out.some((c) => c.kind === 'date' && c.ref === 'today')) {
    push({
      key: 'agg:date:today',
      kind: 'date',
      ref: 'today',
      token: '@today',
      label: '@today',
      detail: `${fallbackToday} · ${timeZone}`,
      periodKind: 'daily',
      periodKey: fallbackToday,
      timeZone,
      hasSavedRecap: false,
    });
  }

  const exactDate = EXACT_DATE_QUERY_RE.exec(query.trim());
  if (exactDate && isValidCalendarDate(exactDate[1]!)) {
    const dk = exactDate[1]!;
    if (!out.some((c) => c.kind === 'date' && c.periodKey === dk && c.ref !== 'today')) {
      push({
        key: `agg:date:${dk}`,
        kind: 'date',
        ref: dk,
        token: `@date:${dk}`,
        label: `@date:${dk}`,
        detail: `${dk} · ${timeZone}`,
        periodKind: 'daily',
        periodKey: dk,
        timeZone,
        hasSavedRecap: false,
      });
    }
  }

  return out;
}

export function extractAggregateMeta(citation: MentionCitation): AggregateCitationMeta | null {
  const maybe = (citation as AggregateMentionCitation).aggregate;
  if (maybe && (maybe.kind === 'host' || maybe.kind === 'date' || maybe.kind === 'recap')) {
    return maybe;
  }
  const nativeId = citation.source?.nativeId ?? '';
  if (nativeId.startsWith('aggregate:host:')) {
    const ref = nativeId.slice('aggregate:host:'.length);
    return {
      kind: 'host',
      ref,
      token: `@host:${citation.source.hostName || ref}`,
      label: `@host:${citation.source.hostName || ref}`,
    };
  }
  if (nativeId.startsWith('aggregate:date:')) {
    const dateKey = nativeId.slice('aggregate:date:'.length);
    return {
      kind: 'date',
      ref: dateKey,
      token: `@date:${dateKey}`,
      label: citation.summary.title || `@date:${dateKey}`,
      periodKind: 'daily',
      periodKey: dateKey,
    };
  }
  if (nativeId.startsWith('aggregate:recap:')) {
    const rest = nativeId.slice('aggregate:recap:'.length);
    const sep = rest.indexOf(':');
    const periodKind = sep > 0 ? (rest.slice(0, sep) as AggregatePeriodKind) : undefined;
    const periodKey = sep > 0 ? rest.slice(sep + 1) : rest;
    return {
      kind: 'recap',
      ref: rest,
      token: `@recap:${periodKey}`,
      label: citation.summary.title || `@recap:${periodKey}`,
      periodKind,
      periodKey,
    };
  }
  return null;
}

export function aggregateCitationChipView(
  citation: MentionCitation,
  hostName: string | null | undefined,
  t?: Translator['t'],
): MentionChipView | null {
  const meta = extractAggregateMeta(citation);
  if (!meta) return null;
  const preview = (citation.summary.preview || citation.items[0]?.text || '').replace(/\s+/g, ' ').trim();
  let source = meta.label;
  if (meta.kind === 'host') {
    const name = hostName || citation.source.hostName || meta.ref;
    source = t ? t('composer.aggregate.sourceHost', { name }) : `Host summary · ${name}`;
  } else if (meta.kind === 'date') {
    const date = meta.periodKey || meta.ref;
    source = t ? t('composer.aggregate.sourceDate', { date }) : `Date digest · ${date}`;
  } else {
    const period = meta.periodKey || meta.ref;
    source = t ? t('composer.aggregate.sourceRecap', { period }) : `Recap · ${period}`;
  }
  const snapshot = citation.truncated
    ? t
      ? t('composer.aggregate.truncatedNote')
      : 'Truncated (read-only digest)'
    : citation.snapshotState === 'frozen'
      ? t
        ? t('composer.snapshot.frozen')
        : 'Frozen snapshot'
      : t
        ? t('composer.snapshot.live')
        : 'Live snapshot';
  return {
    title: meta.label || citation.summary.title,
    source,
    preview: preview.length > 160 ? `${preview.slice(0, 160).trimEnd()}…` : preview,
    snapshot,
    capturedAt: citation.capturedAt,
    itemCount: citation.items.length,
    truncated: citation.truncated,
  };
}

let pendingQueue: PendingChatCitation[] = [];
const pendingListeners = new Set<() => void>();

export function enqueueRecapCitationForChat(
  citation: MentionCitation,
  hostName: string | null = null,
): void {
  const existingIdx = pendingQueue.findIndex((item) => item.identityKey === citation.identityKey);
  const nextItem: PendingChatCitation = {
    identityKey: citation.identityKey,
    hostName: hostName ?? citation.source.hostName ?? null,
    citation,
  };
  if (existingIdx >= 0) {
    pendingQueue = pendingQueue.map((item, idx) => (idx === existingIdx ? nextItem : item));
  } else {
    pendingQueue = [...pendingQueue, nextItem].slice(-MAX_PENDING_HANDOFF_CITATIONS);
  }
  for (const listener of [...pendingListeners]) listener();
}

export function consumePendingChatCitations(): PendingChatCitation[] {
  if (pendingQueue.length === 0) return [];
  const drained = pendingQueue;
  pendingQueue = [];
  return drained;
}

export function peekPendingChatCitations(): readonly PendingChatCitation[] {
  return pendingQueue;
}

export function subscribePendingChatCitations(listener: () => void): () => void {
  pendingListeners.add(listener);
  return () => {
    pendingListeners.delete(listener);
  };
}

export function clearPendingChatCitationsForTest(): void {
  pendingQueue = [];
}

export function dispatchNavigateToSessions(): void {
  if (typeof window === 'undefined' || typeof CustomEvent === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent(NAVIGATE_ACTIVITY_EVENT, { detail: { activity: 'sessions' } }),
  );
}
