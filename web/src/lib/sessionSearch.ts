import type { Host, LogicalProject, ProviderId, SessionStatus, SessionSummary } from './api';
import { normalizeTimestamp } from './format';

export type ArchiveFilterMode = 'active' | 'archived' | 'all';
export type RecencyBucketId = 'today' | 'yesterday' | 'week' | 'earlier';

export interface ParsedClientSearchQuery {
  terms: string[];
  hostToken: string | null;
  projectToken: string | null;
  providerToken: ProviderId | null;
  statusToken: SessionStatus | null;
  archiveToken: ArchiveFilterMode | null;
  unreadOnly: boolean;
  tags: string[];
}

export interface SearchableSessionEntry {
  host: Host;
  session: SessionSummary;
  workspaceKey: string;
  workspaceName: string;
  projectName?: string | null;
}

export interface RankedSessionMatch extends SearchableSessionEntry {
  score: number;
  matchedField: 'title' | 'tags' | 'project' | 'workspace' | 'preview' | 'host' | 'model' | 'id' | null;
  snippet: string | null;
  highlightTerms: string[];
}

export interface HighlightSegment {
  text: string;
  highlighted: boolean;
}

const VALID_STATUSES = new Set<SessionStatus>(['running', 'waiting', 'idle', 'error', 'unknown']);

export function parseSessionSearchQuery(rawQuery: string): ParsedClientSearchQuery {
  const out: ParsedClientSearchQuery = {
    terms: [],
    hostToken: null,
    projectToken: null,
    providerToken: null,
    statusToken: null,
    archiveToken: null,
    unreadOnly: false,
    tags: [],
  };
  const trimmed = rawQuery.trim().slice(0, 200);
  if (!trimmed) return out;
  for (const part of trimmed.split(/\s+/)) {
    const colon = part.indexOf(':');
    if (colon > 0 && colon < part.length - 1) {
      const key = part.slice(0, colon).toLowerCase();
      const val = part.slice(colon + 1).trim();
      const lower = val.toLowerCase();
      if (key === 'host') {
        out.hostToken = val;
        continue;
      }
      if (key === 'project' || key === 'proj') {
        out.projectToken = val;
        continue;
      }
      if (key === 'provider' || key === 'agent') {
        if (lower === 'claude') out.providerToken = 'claude-code';
        else if (lower === 'codex' || lower === 'agy' || lower === 'claude-code') {
          out.providerToken = lower;
        }
        continue;
      }
      if (key === 'status' && VALID_STATUSES.has(lower as SessionStatus)) {
        out.statusToken = lower as SessionStatus;
        continue;
      }
      if (key === 'is') {
        if (lower === 'archived') out.archiveToken = 'archived';
        else if (lower === 'active' || lower === 'open') out.archiveToken = 'active';
        else if (lower === 'all') out.archiveToken = 'all';
        else if (lower === 'unread') out.unreadOnly = true;
        continue;
      }
      if (key === 'tag') {
        out.tags.push(lower);
        continue;
      }
    }
    out.terms.push(part.toLowerCase());
  }
  return out;
}

function isFuzzySubsequence(text: string, query: string): boolean {
  if (query.length < 3 || text.length > 240) return false;
  let qi = 0;
  for (let i = 0; i < text.length && qi < query.length; i += 1) {
    if (text[i] === query[qi]) qi += 1;
  }
  return qi === query.length;
}

function snippetAround(text: string, term: string, radius = 48): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  const idx = clean.toLowerCase().indexOf(term.toLowerCase());
  if (idx < 0) return clean.slice(0, 100);
  const start = Math.max(0, idx - radius);
  const end = Math.min(clean.length, idx + term.length + radius);
  return `${start > 0 ? '…' : ''}${clean.slice(start, end)}${end < clean.length ? '…' : ''}`;
}

export function searchRankedSessions(
  entries: readonly SearchableSessionEntry[],
  query: string,
  filters: {
    hostFilter?: string;
    projectFilter?: string;
    providerFilter?: ProviderId | 'all';
    statusFilter?: SessionStatus | 'all';
    archiveFilter?: ArchiveFilterMode;
    logicalProjects?: readonly LogicalProject[];
  } = {},
): RankedSessionMatch[] {
  const parsed = parseSessionSearchQuery(query);
  const projectNames = new Map((filters.logicalProjects ?? []).map((p) => [p.id, p.name]));
  const archiveMode = parsed.archiveToken ?? filters.archiveFilter;
  const hostFilter = filters.hostFilter && filters.hostFilter !== 'all' ? filters.hostFilter : null;
  const projectFilter = filters.projectFilter && filters.projectFilter !== 'all' ? filters.projectFilter : null;
  const providerFilter =
    parsed.providerToken ??
    (filters.providerFilter && filters.providerFilter !== 'all' ? filters.providerFilter : null);
  const statusFilter =
    parsed.statusToken ??
    (filters.statusFilter && filters.statusFilter !== 'all' ? filters.statusFilter : null);

  const matches: RankedSessionMatch[] = [];
  for (const entry of entries) {
    const { host, session, workspaceName } = entry;
    const projectName =
      entry.projectName ??
      (session.projectId ? projectNames.get(session.projectId) ?? null : null);

    if (archiveMode === 'active' && session.archived === true) continue;
    if (archiveMode === 'archived' && session.archived !== true) continue;
    if (hostFilter && host.id !== hostFilter) continue;
    if (parsed.hostToken) {
      const token = parsed.hostToken.toLowerCase();
      if (host.id.toLowerCase() !== token && !host.name.toLowerCase().includes(token)) continue;
    }
    if (projectFilter && session.projectId !== projectFilter) continue;
    if (parsed.projectToken) {
      const token = parsed.projectToken.toLowerCase();
      const pMatch =
        (session.projectId ?? '').toLowerCase() === token ||
        (projectName ?? '').toLowerCase().includes(token) ||
        workspaceName.toLowerCase().includes(token);
      if (!pMatch) continue;
    }
    if (providerFilter && session.provider !== providerFilter) continue;
    if (statusFilter && session.status !== statusFilter) continue;
    if (parsed.unreadOnly && session.markedUnread !== true) continue;
    if (parsed.tags.length > 0) {
      const sTags = (session.tags ?? []).map((t) => t.toLowerCase());
      if (!parsed.tags.every((tag) => sTags.some((st) => st.includes(tag)))) continue;
    }

    if (parsed.terms.length === 0) {
      matches.push({
        ...entry,
        projectName,
        score: 1,
        matchedField: null,
        snippet: session.preview ? session.preview.slice(0, 100) : null,
        highlightTerms: [],
      });
      continue;
    }

    const title = (session.title ?? '').toLowerCase();
    const tags = (session.tags ?? []).join(' ').toLowerCase();
    const project = (projectName ?? '').toLowerCase();
    const workspace = `${workspaceName} ${session.cwd ?? ''}`.toLowerCase();
    const preview = (session.preview ?? '').toLowerCase();
    const hostText = `${host.name} ${host.id}`.toLowerCase();
    const model = (session.model ?? '').toLowerCase();
    const id = `${session.id} ${session.nativeId ?? ''}`.toLowerCase();

    let score = 0;
    let bestField: RankedSessionMatch['matchedField'] = null;
    let bestWeight = 0;
    let snippet: string | null = null;
    let missed = false;

    const bump = (field: NonNullable<RankedSessionMatch['matchedField']>, weight: number) => {
      score += weight;
      if (weight > bestWeight) {
        bestWeight = weight;
        bestField = field;
      }
    };

    for (const term of parsed.terms) {
      let hit = false;
      if (title === term) {
        bump('title', 120);
        hit = true;
      } else if (title.startsWith(term)) {
        bump('title', 90);
        hit = true;
      } else if (title.includes(term)) {
        bump('title', 65);
        hit = true;
      }
      if (tags.includes(term)) {
        bump('tags', 40);
        hit = true;
      }
      if (project.includes(term)) {
        bump('project', 36);
        hit = true;
      }
      if (workspace.includes(term)) {
        bump('workspace', 30);
        hit = true;
      }
      if (preview.includes(term)) {
        bump('preview', 24);
        if (!snippet && session.preview) snippet = snippetAround(session.preview, term);
        hit = true;
      }
      if (hostText.includes(term)) {
        bump('host', 16);
        hit = true;
      }
      if (model.includes(term)) {
        bump('model', 14);
        hit = true;
      }
      if (id.includes(term)) {
        bump('id', 12);
        hit = true;
      }
      if (!hit && isFuzzySubsequence(title, term)) {
        bump('title', 10);
        hit = true;
      }
      if (!hit) {
        missed = true;
        break;
      }
    }
    if (missed) continue;

    matches.push({
      ...entry,
      projectName,
      score,
      matchedField: bestField,
      snippet: snippet ?? (session.preview ? session.preview.slice(0, 100) : null),
      highlightTerms: parsed.terms,
    });
  }

  return matches.sort(
    (left, right) =>
      right.score - left.score ||
      (normalizeTimestamp(right.session.updatedAt) ?? 0) -
        (normalizeTimestamp(left.session.updatedAt) ?? 0),
  );
}

/** XSS-safe highlight segment splitter for React rendering (no innerHTML). */
export function splitHighlightSegments(
  text: string,
  terms: readonly string[],
): HighlightSegment[] {
  if (!text) return [];
  const valid = [...new Set(terms.map((t) => t.trim().toLowerCase()).filter(Boolean))].sort(
    (a, b) => b.length - a.length,
  );
  if (valid.length === 0) return [{ text, highlighted: false }];
  const escaped = valid.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const re = new RegExp(`(${escaped.join('|')})`, 'gi');
  const segments: HighlightSegment[] = [];
  let cursor = 0;
  for (const match of text.matchAll(re)) {
    const start = match.index ?? 0;
    const hit = match[0];
    if (start > cursor) segments.push({ text: text.slice(cursor, start), highlighted: false });
    if (hit) segments.push({ text: hit, highlighted: true });
    cursor = start + hit.length;
  }
  if (cursor < text.length) segments.push({ text: text.slice(cursor), highlighted: false });
  return segments;
}

export function groupSessionsByRecency<T extends { session: SessionSummary }>(
  items: readonly T[],
  nowMs = Date.now(),
): Array<{ bucket: RecencyBucketId; items: T[] }> {
  const nowDate = new Date(nowMs);
  const startOfToday = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate(),
  ).getTime();
  const startOfYesterday = startOfToday - 24 * 3600_000;
  const startOfWeek = startOfToday - 6 * 24 * 3600_000;

  const buckets: Record<RecencyBucketId, T[]> = {
    today: [],
    yesterday: [],
    week: [],
    earlier: [],
  };

  const sorted = [...items].sort(
    (a, b) =>
      (normalizeTimestamp(b.session.updatedAt) ?? 0) -
      (normalizeTimestamp(a.session.updatedAt) ?? 0),
  );
  for (const item of sorted) {
    const ts = normalizeTimestamp(item.session.updatedAt) ?? 0;
    if (ts >= startOfToday) buckets.today.push(item);
    else if (ts >= startOfYesterday) buckets.yesterday.push(item);
    else if (ts >= startOfWeek) buckets.week.push(item);
    else buckets.earlier.push(item);
  }
  const order: RecencyBucketId[] = ['today', 'yesterday', 'week', 'earlier'];
  return order
    .filter((bucket) => buckets[bucket].length > 0)
    .map((bucket) => ({ bucket, items: buckets[bucket] }));
}
