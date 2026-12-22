import type {
  AttentionItem,
  HostGroup,
  SessionSummary,
  WorkspaceSummary,
} from '../../domain/types';
import type { WorkEventEnvelope, WorkGatewayEvent, WorkGatewaySnapshot } from './types';

const MAX_HOSTS = 1_000;
export const MAX_WORKSPACES = 2_000;
export const MAX_SESSIONS = 10_000;
export const MAX_ATTENTION = 10_000;
const MAX_ACTIONS = 32;
const MAX_ID_LENGTH = 256;
// Matches mobile-contracts DEFAULT_MAX_JSON_STRING_LENGTH.
export const MAX_TEXT_LENGTH = 16 * 1024;
const MAX_COUNT = 1_000_000;

const PROVIDERS = new Set(['codex', 'claude-code', 'agy']);
const SESSION_STATUSES = new Set([
  'running',
  'waiting',
  'completed',
  'failed',
  'idle',
  'outcome-unknown',
]);
const HOST_HEALTH = new Set(['online', 'offline', 'degraded']);
const WORKSPACE_KINDS = new Set(['workspace', 'worktree']);
const ATTENTION_KINDS = new Set([
  'approval',
  'user-input',
  'failure',
  'completion',
  'unknown',
]);
const ATTENTION_SEVERITIES = new Set(['normal', 'warning', 'danger']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function isBoundedInteger(value: unknown, minimum: number, maximum: number): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= minimum &&
    value <= maximum
  );
}

function hasLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}

function isSafeId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= MAX_ID_LENGTH &&
    !hasLoneSurrogate(value) &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

function isText(value: unknown, allowEmpty = false): value is string {
  return (
    typeof value === 'string' &&
    value.length <= MAX_TEXT_LENGTH &&
    (allowEmpty || value.trim().length > 0) &&
    !hasLoneSurrogate(value) &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)
  );
}

interface SnapshotTracker {
  readonly hostIds: Set<string>;
  readonly workspaceIds: Set<string>;
  readonly sessionIds: Set<string>;
  workspaceCount: number;
  sessionCount: number;
}

function normalizeProvider(value: unknown): SessionSummary['provider'] | null {
  if (value === 'claude-code') return 'claude';
  if (value === 'codex' || value === 'agy') return value;
  return null;
}

function parseSession(value: unknown, tracker?: SnapshotTracker): SessionSummary | null {
  if (tracker && tracker.sessionCount >= MAX_SESSIONS) return null;
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, [
      'id',
      'title',
      'provider',
      'providerLabel',
      'modelLabel',
      'status',
      'updatedLabel',
      'unread',
      'workspaceId',
      'workspaceName',
      'hostName',
      'attentionId',
    ]) ||
    !isSafeId(value.id) ||
    !isText(value.title) ||
    typeof value.provider !== 'string' ||
    !PROVIDERS.has(value.provider) ||
    !isText(value.providerLabel) ||
    !isText(value.modelLabel) ||
    typeof value.status !== 'string' ||
    !SESSION_STATUSES.has(value.status) ||
    !isText(value.updatedLabel) ||
    typeof value.unread !== 'boolean' ||
    !isSafeId(value.workspaceId) ||
    !isText(value.workspaceName) ||
    !isText(value.hostName) ||
    (value.attentionId !== undefined && !isSafeId(value.attentionId))
  ) {
    return null;
  }
  const provider = normalizeProvider(value.provider);
  if (!provider) return null;
  if (tracker) {
    if (tracker.sessionIds.has(value.id)) return null;
    tracker.sessionIds.add(value.id);
    tracker.sessionCount += 1;
  }
  return {
    id: value.id,
    title: value.title,
    provider,
    providerLabel: value.providerLabel,
    modelLabel: value.modelLabel,
    status: value.status as SessionSummary['status'],
    updatedLabel: value.updatedLabel,
    unread: value.unread,
    workspaceId: value.workspaceId,
    workspaceName: value.workspaceName,
    hostName: value.hostName,
    ...(value.attentionId === undefined ? {} : { attentionId: value.attentionId }),
  };
}

function parseWorkspace(value: unknown, tracker: SnapshotTracker): WorkspaceSummary | null {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, [
      'id',
      'name',
      'kind',
      'branchLabel',
      'runningCount',
      'pendingCount',
      'sessions',
    ]) ||
    !isSafeId(value.id) ||
    !isText(value.name) ||
    typeof value.kind !== 'string' ||
    !WORKSPACE_KINDS.has(value.kind) ||
    (value.branchLabel !== undefined && !isText(value.branchLabel)) ||
    !isBoundedInteger(value.runningCount, 0, MAX_COUNT) ||
    !isBoundedInteger(value.pendingCount, 0, MAX_COUNT) ||
    !Array.isArray(value.sessions) ||
    value.sessions.length > MAX_SESSIONS
  ) {
    return null;
  }
  if (tracker.workspaceIds.has(value.id)) return null;
  if (tracker.workspaceCount >= MAX_WORKSPACES) return null;
  tracker.workspaceIds.add(value.id);
  tracker.workspaceCount += 1;
  const sessions: SessionSummary[] = [];
  for (let index = 0; index < value.sessions.length; index += 1) {
    const session = parseSession(value.sessions[index], tracker);
    if (!session || session.workspaceId !== value.id) return null;
    sessions.push(session);
  }
  return {
    id: value.id,
    name: value.name,
    kind: value.kind as WorkspaceSummary['kind'],
    ...(value.branchLabel === undefined ? {} : { branchLabel: value.branchLabel }),
    runningCount: value.runningCount,
    pendingCount: value.pendingCount,
    sessions,
  };
}

function parseHost(value: unknown, tracker: SnapshotTracker): HostGroup | null {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ['id', 'name', 'health', 'workspaces']) ||
    !isSafeId(value.id) ||
    !isText(value.name) ||
    typeof value.health !== 'string' ||
    !HOST_HEALTH.has(value.health) ||
    !Array.isArray(value.workspaces) ||
    value.workspaces.length > MAX_WORKSPACES
  ) {
    return null;
  }
  if (tracker.hostIds.has(value.id)) return null;
  tracker.hostIds.add(value.id);
  const workspaces: WorkspaceSummary[] = [];
  for (let index = 0; index < value.workspaces.length; index += 1) {
    const workspace = parseWorkspace(value.workspaces[index], tracker);
    if (!workspace) return null;
    workspaces.push(workspace);
  }
  return {
    id: value.id,
    name: value.name,
    health: value.health as HostGroup['health'],
    workspaces,
  };
}

function parseAttention(value: unknown, seenIds?: Set<string>): AttentionItem | null {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, [
      'id',
      'kind',
      'sessionId',
      'title',
      'summary',
      'workspaceLabel',
      'hostLabel',
      'createdLabel',
      'severity',
      'allowedActions',
    ]) ||
    !isSafeId(value.id) ||
    typeof value.kind !== 'string' ||
    !ATTENTION_KINDS.has(value.kind) ||
    (value.sessionId !== undefined && !isSafeId(value.sessionId)) ||
    !isText(value.title) ||
    !isText(value.summary, true) ||
    !isText(value.workspaceLabel) ||
    !isText(value.hostLabel) ||
    !isText(value.createdLabel) ||
    typeof value.severity !== 'string' ||
    !ATTENTION_SEVERITIES.has(value.severity) ||
    !Array.isArray(value.allowedActions) ||
    value.allowedActions.length > MAX_ACTIONS ||
    Array.from(value.allowedActions).some((action) => !isSafeId(action))
  ) {
    return null;
  }
  if (seenIds) {
    if (seenIds.has(value.id)) return null;
    seenIds.add(value.id);
  }
  return {
    id: value.id,
    kind: value.kind as AttentionItem['kind'],
    ...(value.sessionId === undefined ? {} : { sessionId: value.sessionId }),
    title: value.title,
    summary: value.summary,
    workspaceLabel: value.workspaceLabel,
    hostLabel: value.hostLabel,
    createdLabel: value.createdLabel,
    severity: value.severity as AttentionItem['severity'],
    allowedActions: [...value.allowedActions] as string[],
  };
}

function parseHosts(value: unknown, tracker: SnapshotTracker): HostGroup[] | null {
  if (!Array.isArray(value) || value.length > MAX_HOSTS) return null;
  const hosts: HostGroup[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const host = parseHost(value[index], tracker);
    if (!host) return null;
    hosts.push(host);
  }
  return hosts;
}

export function parseWorkGatewaySnapshot(value: unknown): WorkGatewaySnapshot | null {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ['streamId', 'epoch', 'seq', 'hosts', 'attention']) ||
    !isSafeId(value.streamId) ||
    !isSafeId(value.epoch) ||
    !isBoundedInteger(value.seq, 0, Number.MAX_SAFE_INTEGER) ||
    !Array.isArray(value.attention) ||
    value.attention.length > MAX_ATTENTION
  ) {
    return null;
  }
  const tracker: SnapshotTracker = {
    hostIds: new Set(),
    workspaceIds: new Set(),
    sessionIds: new Set(),
    workspaceCount: 0,
    sessionCount: 0,
  };
  const hosts = parseHosts(value.hosts, tracker);
  if (!hosts) return null;
  const attention: AttentionItem[] = [];
  const attentionIds = new Set<string>();
  for (let index = 0; index < value.attention.length; index += 1) {
    const item = parseAttention(value.attention[index], attentionIds);
    if (!item) return null;
    attention.push(item);
  }
  return {
    streamId: value.streamId,
    epoch: value.epoch,
    seq: value.seq,
    hosts,
    attention,
  };
}

export function parseWorkEventEnvelope(value: unknown): WorkEventEnvelope | null {
  if (
    !isRecord(value) ||
    !isSafeId(value.streamId) ||
    !isSafeId(value.epoch) ||
    !isBoundedInteger(value.seq, 1, Number.MAX_SAFE_INTEGER)
  ) {
    return null;
  }
  return { streamId: value.streamId, epoch: value.epoch, seq: value.seq };
}

export function parseWorkGatewayEvent(value: unknown): WorkGatewayEvent | null {
  const envelope = parseWorkEventEnvelope(value);
  if (!envelope || !isRecord(value)) return null;
  if (value.type === 'session.upsert') {
    if (
      !hasOnlyKeys(value, [
        'type',
        'streamId',
        'epoch',
        'seq',
        'hostId',
        'workspaceId',
        'session',
      ]) ||
      !isSafeId(value.hostId) ||
      !isSafeId(value.workspaceId)
    ) {
      return null;
    }
    const session = parseSession(value.session);
    return session && session.workspaceId === value.workspaceId
      ? { type: 'session.upsert', ...envelope, hostId: value.hostId, workspaceId: value.workspaceId, session }
      : null;
  }
  if (value.type === 'session.remove') {
    if (
      !hasOnlyKeys(value, ['type', 'streamId', 'epoch', 'seq', 'sessionId']) ||
      !isSafeId(value.sessionId)
    ) {
      return null;
    }
    return { type: 'session.remove', ...envelope, sessionId: value.sessionId };
  }
  if (value.type === 'attention.upsert') {
    if (
      !hasOnlyKeys(value, ['type', 'streamId', 'epoch', 'seq', 'item'])
    ) {
      return null;
    }
    const item = parseAttention(value.item);
    return item ? { type: 'attention.upsert', ...envelope, item } : null;
  }
  if (value.type === 'attention.remove') {
    if (
      !hasOnlyKeys(value, ['type', 'streamId', 'epoch', 'seq', 'attentionId']) ||
      !isSafeId(value.attentionId)
    ) {
      return null;
    }
    return { type: 'attention.remove', ...envelope, attentionId: value.attentionId };
  }
  return null;
}
