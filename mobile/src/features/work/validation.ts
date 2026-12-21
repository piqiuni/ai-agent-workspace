import type {
  AttentionItem,
  HostGroup,
  SessionSummary,
  WorkspaceSummary,
} from '../../domain/types';
import type { WorkEventEnvelope, WorkGatewayEvent, WorkGatewaySnapshot } from './types';

const MAX_HOSTS = 1_000;
const MAX_WORKSPACES = 2_000;
const MAX_SESSIONS = 10_000;
const MAX_ATTENTION = 10_000;
const MAX_ACTIONS = 32;
const MAX_ID_LENGTH = 256;
const MAX_TEXT_LENGTH = 512;
const MAX_COUNT = 1_000_000;

const PROVIDERS = new Set(['codex', 'claude', 'agy', 'direct']);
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

function isSafeId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= MAX_ID_LENGTH &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

function isText(value: unknown, allowEmpty = false): value is string {
  return (
    typeof value === 'string' &&
    value.length <= MAX_TEXT_LENGTH &&
    (allowEmpty || value.trim().length > 0) &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)
  );
}

function parseSession(value: unknown): SessionSummary | null {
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
  return {
    id: value.id,
    title: value.title,
    provider: value.provider as SessionSummary['provider'],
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

function parseWorkspace(value: unknown): WorkspaceSummary | null {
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
  const sessions = Array.from(value.sessions, parseSession);
  if (sessions.some((session) => session === null)) return null;
  return {
    id: value.id,
    name: value.name,
    kind: value.kind as WorkspaceSummary['kind'],
    ...(value.branchLabel === undefined ? {} : { branchLabel: value.branchLabel }),
    runningCount: value.runningCount,
    pendingCount: value.pendingCount,
    sessions: sessions as SessionSummary[],
  };
}

function parseHost(value: unknown): HostGroup | null {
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
  const workspaces = Array.from(value.workspaces, parseWorkspace);
  if (workspaces.some((workspace) => workspace === null)) return null;
  return {
    id: value.id,
    name: value.name,
    health: value.health as HostGroup['health'],
    workspaces: workspaces as WorkspaceSummary[],
  };
}

function parseAttention(value: unknown): AttentionItem | null {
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

function parseHosts(value: unknown): HostGroup[] | null {
  if (!Array.isArray(value) || value.length > MAX_HOSTS) return null;
  const hosts = Array.from(value, parseHost);
  if (hosts.some((host) => host === null)) return null;
  const parsed = hosts as HostGroup[];
  const hostIds = new Set<string>();
  const workspaceIds = new Set<string>();
  const sessionIds = new Set<string>();
  let sessionCount = 0;
  for (const host of parsed) {
    if (hostIds.has(host.id)) return null;
    hostIds.add(host.id);
    for (const workspace of host.workspaces) {
      if (workspaceIds.has(workspace.id)) return null;
      workspaceIds.add(workspace.id);
      sessionCount += workspace.sessions.length;
      if (sessionCount > MAX_SESSIONS) return null;
      for (const session of workspace.sessions) {
        if (sessionIds.has(session.id)) return null;
        sessionIds.add(session.id);
      }
    }
  }
  return parsed;
}

export function parseWorkGatewaySnapshot(value: unknown): WorkGatewaySnapshot | null {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ['epoch', 'sequence', 'hosts', 'attention']) ||
    !isSafeId(value.epoch) ||
    !isBoundedInteger(value.sequence, 0, Number.MAX_SAFE_INTEGER) ||
    !Array.isArray(value.attention) ||
    value.attention.length > MAX_ATTENTION
  ) {
    return null;
  }
  const hosts = parseHosts(value.hosts);
  const attention = Array.from(value.attention, parseAttention);
  if (
    !hosts ||
    attention.some((item) => item === null) ||
    new Set((attention as AttentionItem[]).map((item) => item.id)).size !== attention.length
  ) {
    return null;
  }
  return {
    epoch: value.epoch,
    sequence: value.sequence,
    hosts,
    attention: attention as AttentionItem[],
  };
}

export function parseWorkEventEnvelope(value: unknown): WorkEventEnvelope | null {
  if (
    !isRecord(value) ||
    !isSafeId(value.epoch) ||
    !isBoundedInteger(value.sequence, 1, Number.MAX_SAFE_INTEGER)
  ) {
    return null;
  }
  return { epoch: value.epoch, sequence: value.sequence };
}

export function parseWorkGatewayEvent(value: unknown): WorkGatewayEvent | null {
  const envelope = parseWorkEventEnvelope(value);
  if (!envelope || !isRecord(value)) return null;
  if (value.type === 'session.upsert') {
    if (
      !hasOnlyKeys(value, [
        'type',
        'epoch',
        'sequence',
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
      !hasOnlyKeys(value, ['type', 'epoch', 'sequence', 'sessionId']) ||
      !isSafeId(value.sessionId)
    ) {
      return null;
    }
    return { type: 'session.remove', ...envelope, sessionId: value.sessionId };
  }
  if (value.type === 'attention.upsert') {
    if (
      !hasOnlyKeys(value, ['type', 'epoch', 'sequence', 'item'])
    ) {
      return null;
    }
    const item = parseAttention(value.item);
    return item ? { type: 'attention.upsert', ...envelope, item } : null;
  }
  if (value.type === 'attention.remove') {
    if (
      !hasOnlyKeys(value, ['type', 'epoch', 'sequence', 'attentionId']) ||
      !isSafeId(value.attentionId)
    ) {
      return null;
    }
    return { type: 'attention.remove', ...envelope, attentionId: value.attentionId };
  }
  return null;
}
