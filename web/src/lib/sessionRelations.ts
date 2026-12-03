import type { ConversationArchiveAncestor } from './api/types';
import type {
  SessionRelationEndpoint,
  SessionRelationsResponse,
} from './sessionRelationsContract';

export type SessionRelationState = 'bound' | 'unbound' | 'invalid';
export type RelationAvailabilityState =
  | 'reachable'
  | 'archived'
  | 'offline'
  | 'unavailable'
  | 'unknown';

export interface NormalizedRelationAvailability {
  state: RelationAvailabilityState;
  reason: string | null;
}

export interface SessionRelationProjection {
  state: SessionRelationState;
  source: SessionRelationEndpoint | null;
  target: SessionRelationEndpoint | null;
  availability: {
    source: NormalizedRelationAvailability;
    target: NormalizedRelationAvailability;
  };
  delegationCount: number;
}

export interface SourceNavigation {
  openable: boolean;
  reason:
    | 'unbound'
    | 'invalid'
    | 'archived'
    | 'offline'
    | 'unavailable'
    | 'unknown'
    | 'no-navigator'
    | null;
}

const REACHABLE = new Set([
  'available',
  'connected',
  'online',
  'ok',
  'reachable',
  'ready',
]);
const OFFLINE = new Set([
  'disabled',
  'disconnected',
  'error',
  'missing',
  'not_found',
  'offline',
  'unreachable',
]);
const UNAVAILABLE = new Set([
  'blocked',
  'expired',
  'forbidden',
  'unavailable',
]);
const UNBOUND = new Set(['none', 'orphan', 'unbound']);
const INVALID = new Set(['invalid', 'malformed', 'unresolved']);

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : null;
}

function textOf(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

function resolutionText(value: unknown): string {
  if (typeof value === 'string' && value.trim()) return value.trim();
  const record = recordOf(value);
  return (
    textOf(record?.kind, record?.state, record?.value, record?.type) ?? 'unknown'
  );
}

function endpointOf(value: unknown): SessionRelationEndpoint | null {
  const record = recordOf(value);
  if (!record) return null;
  const identityKey = textOf(record.identityKey);
  const hostId = textOf(record.hostId);
  const sessionId = textOf(record.sessionId, record.id, record.nativeId);
  const archivedBy = Array.isArray(record.archivedBy)
    ? (record.archivedBy as ConversationArchiveAncestor[])
    : [];
  if (!identityKey && !hostId && !sessionId) return null;
  return {
    identityKey: identityKey ?? '',
    hostId: hostId ?? '',
    sessionId: sessionId ?? '',
    resolution: resolutionText(record.resolution),
    archived: record.archived === true,
    archivedBy,
    archivedByUnresolved: record.archivedByUnresolved === true,
    delegationCount:
      typeof record.delegationCount === 'number'
        ? record.delegationCount
        : undefined,
    title: textOf(record.title),
  };
}

function availabilityState(value: unknown): RelationAvailabilityState {
  if (typeof value !== 'string') return 'unknown';
  const normalized = value.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (REACHABLE.has(normalized)) return 'reachable';
  if (normalized === 'archived') return 'archived';
  if (OFFLINE.has(normalized)) return 'offline';
  if (UNAVAILABLE.has(normalized)) return 'unavailable';
  return 'unknown';
}

export function normalizeRelationAvailability(
  value: unknown,
): NormalizedRelationAvailability {
  if (value === true) return { state: 'reachable', reason: null };
  if (value === false) return { state: 'offline', reason: null };
  if (typeof value === 'string') {
    return { state: availabilityState(value), reason: null };
  }
  const record = recordOf(value);
  if (!record) return { state: 'unknown', reason: null };
  const reason = textOf(record.reason, record.detail, record.message, record.error);
  const declared = availabilityState(
    textOf(record.state, record.status, record.availability, record.code) ?? '',
  );
  if (declared !== 'unknown') return { state: declared, reason };
  if (record.reachable === true || record.available === true || record.ok === true) {
    return { state: 'reachable', reason };
  }
  if (record.reachable === false || record.available === false || record.ok === false) {
    return { state: 'offline', reason };
  }
  return {
    state: reason ? 'unavailable' : 'unknown',
    reason,
  };
}

export function boundedDelegationCount(value: unknown): number {
  const numeric =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim()
        ? Number(value)
        : Number.NaN;
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  return Math.min(99, Math.floor(numeric));
}

/**
 * Relation endpoints carry Provider-native IDs. The Rail indexes AGY and
 * Claude sessions with their canonical prefixes, so navigation must restore
 * that prefix without asking a Host to resolve the source again.
 */
export function relationIndexSessionId(
  source: SessionRelationEndpoint | null,
): string | null {
  if (!source?.sessionId) return null;
  const prefix = 'conversation:v1:';
  let tuple: unknown = null;
  if (source.identityKey?.startsWith(prefix)) {
    try {
      tuple = JSON.parse(source.identityKey.slice(prefix.length));
    } catch {
      tuple = null;
    }
  }
  const provider = Array.isArray(tuple) && typeof tuple[0] === 'string' ? tuple[0] : null;
  if (provider === 'agy' && !source.sessionId.startsWith('agy:')) {
    return `agy:${source.sessionId}`;
  }
  if (provider === 'claude-code' && !source.sessionId.startsWith('claude:')) {
    return `claude:${source.sessionId}`;
  }
  return source.sessionId;
}

export function delegationCountLabel(value: unknown): string | null {
  const numeric =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim()
        ? Number(value)
        : Number.NaN;
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  const bounded = boundedDelegationCount(numeric);
  return numeric > 99 ? `${bounded}+` : String(bounded);
}

function classify(
  source: SessionRelationEndpoint | null,
  rawResolution: unknown,
): SessionRelationState {
  if (!source) return 'unbound';
  const normalized = resolutionText(rawResolution).toLowerCase();
  if (UNBOUND.has(normalized)) return 'unbound';
  if (INVALID.has(normalized)) return 'invalid';
  if (!source.identityKey?.startsWith('conversation:v1:')) return 'invalid';
  if (!source.hostId || !source.sessionId) return 'invalid';
  return 'bound';
}

/**
 * Pure projection of the read-only session relation payload. Missing relation
 * data is explicitly unbound or invalid; it is never promoted into a writable
 * source.
 */
export function projectSessionRelation(
  raw: unknown,
  fallbackDelegationCount: unknown = 0,
): SessionRelationProjection {
  const body = recordOf(raw);
  const relation = recordOf(body?.relation) ?? body;
  const rawSource =
    relation && 'source' in relation ? relation.source : body?.identityKey ? body : null;
  const source = endpointOf(rawSource);
  const target = endpointOf(relation?.target);
  const availability = recordOf(relation?.availability);
  const state = classify(source, source?.resolution);
  return {
    state,
    source,
    target,
    availability: {
      source: normalizeRelationAvailability(availability?.source),
      target: normalizeRelationAvailability(availability?.target),
    },
    delegationCount: boundedDelegationCount(
      relation?.delegationCount ??
        body?.delegationCount ??
        source?.delegationCount ??
        fallbackDelegationCount,
    ),
  };
}

/**
 * Navigation is deliberately fail-closed: only an explicit reachable and
 * unarchived source may be opened, and an archived/offline source is never
 * loaded just to inspect it.
 */
export function sourceNavigation(
  projection: SessionRelationProjection,
  hasNavigator = true,
): SourceNavigation {
  if (projection.state === 'unbound') return { openable: false, reason: 'unbound' };
  if (projection.state === 'invalid') return { openable: false, reason: 'invalid' };
  if (!projection.source) return { openable: false, reason: 'unbound' };
  if (projection.source.archived) return { openable: false, reason: 'archived' };
  const availability = projection.availability.source;
  if (availability.state === 'archived') return { openable: false, reason: 'archived' };
  if (availability.state === 'offline') return { openable: false, reason: 'offline' };
  if (availability.state === 'unavailable') {
    return { openable: false, reason: 'unavailable' };
  }
  if (availability.state === 'unknown') return { openable: false, reason: 'unknown' };
  if (!hasNavigator) return { openable: false, reason: 'no-navigator' };
  return { openable: true, reason: null };
}

export type SessionRelationPayload = SessionRelationsResponse;
