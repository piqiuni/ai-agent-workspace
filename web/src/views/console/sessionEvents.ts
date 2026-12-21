import { desktopBridge } from '../../lib/desktop';
import { asRecord, normalizeTimestamp, readString } from '../../lib/format';
import type {
  AcpConfigOption,
  AcpUsage,
  ApprovalEvent,
  Item,
  SessionStatus,
  SessionSummary,
  Turn,
} from '../../lib/api';
import { ApiError } from '../../lib/api';
import { readUsage } from '../../lib/sessionUsage';
import { unarchiveBlockedReason } from '../../lib/sessionArchive';
import type { TurnView } from '../../lib/transcriptStore';
import type { SessionExternalActivityEvidence } from '../../../../server/src/sessions/ownershipEvidence.js';
import { tNow } from '../../i18n/store';
import { localizedWorkspaceError } from '../../lib/workspaceVerification';

const READ_KEY = 'codex-hub.read.v1';

export function loadWidth(
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  try {
    const raw = desktopBridge.storage.getItem(key);
    if (raw !== null) {
      const value = Number(raw);
      if (Number.isFinite(value)) return Math.min(max, Math.max(min, value));
    }
  } catch {
    /* private mode */
  }
  return fallback;
}

export function sessionKey(hostId: string, sessionId: string): string {
  return `${hostId}:${sessionId}`;
}

export function loadReadMap(): Record<string, number> {
  try {
    const raw = desktopBridge.storage.getItem(READ_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    const record = asRecord(parsed);
    if (!record) return {};
    const next: Record<string, number> = {};
    for (const [key, value] of Object.entries(record)) {
      if (typeof value === 'number') next[key] = value;
    }
    return next;
  } catch {
    return {};
  }
}

export function saveReadMap(map: Record<string, number>): void {
  try {
    desktopBridge.storage.setItem(READ_KEY, JSON.stringify(map));
  } catch {
    // Private-mode storage failures should not break the console.
  }
}

export function readSnapshot(
  data: unknown,
): { session: SessionSummary; turns: Turn[]; usage: AcpUsage | null; hasOlder: boolean } | null {
  const record = asRecord(data);
  if (!record) return null;
  const session = asRecord(record.session);
  if (!session || !Array.isArray(record.turns)) return null;
  return {
    session: session as unknown as SessionSummary,
    turns: record.turns.filter(isTurnRecord) as Turn[],
    usage: readUsage(record.usage),
    hasOlder: record.hasOlder === true,
  };
}

export function isTurnRecord(value: unknown): boolean {
  const record = asRecord(value);
  return Boolean(record && typeof record.id === 'string' && Array.isArray(record.items));
}

export function readTurn(data: unknown): Turn | null {
  const record = asRecord(data);
  const turn = record ? asRecord(record.turn) : null;
  return turn && typeof turn.id === 'string' && Array.isArray(turn.items)
    ? (turn as unknown as Turn)
    : null;
}

export function readItemEvent(data: unknown): { turnId: string; item: Item } | null {
  const record = asRecord(data);
  if (!record) return null;
  const item = asRecord(record.item);
  const turnId = readString(record, 'turnId');
  if (!turnId || !item || typeof item.id !== 'string' || typeof item.type !== 'string') {
    return null;
  }
  return { turnId, item: item as unknown as Item };
}

export function readStatusEvent(
  data: unknown,
): {
  status: SessionStatus;
  threadId: string;
  externalBusy: boolean;
  liveOwner: 'hub' | 'external' | null;
  externalActivity: SessionExternalActivityEvidence | null;
} | null {
  const record = asRecord(data);
  if (!record) return null;
  const status = readString(record, 'status');
  const threadId = readString(record, 'threadId');
  if (!status || !threadId) return null;
  const allowed: SessionStatus[] = ['running', 'waiting', 'idle', 'error', 'unknown'];
  if (!allowed.includes(status as SessionStatus)) return null;
  const liveOwnerValue = readString(record, 'liveOwner');
  const liveOwner =
    liveOwnerValue === 'hub' || liveOwnerValue === 'external'
      ? liveOwnerValue
      : null;
  const rawEvidence = asRecord(record.externalActivity);
  const source = rawEvidence ? readString(rawEvidence, 'source') : null;
  const allowedSources = new Set<SessionExternalActivityEvidence['source']>([
    'codex-writer-lock',
    'paseo-metadata',
    'agy-transcript',
    'send-conflict',
  ]);
  const observedAt = rawEvidence?.observedAt;
  const expiresAt = rawEvidence?.expiresAt;
  const externalActivity =
    source &&
    allowedSources.has(source as SessionExternalActivityEvidence['source']) &&
    typeof observedAt === 'number' &&
    typeof expiresAt === 'number'
      ? {
          source: source as SessionExternalActivityEvidence['source'],
          observedAt,
          expiresAt,
        }
      : null;
  return {
    status: status as SessionStatus,
    threadId,
    externalBusy: record.externalBusy === true,
    liveOwner,
    externalActivity,
  };
}

export function readApprovalEvent(data: unknown): ApprovalEvent | null {
  const record = asRecord(data);
  if (!record) return null;
  const approvalId = readString(record, 'approvalId');
  const kind = readString(record, 'kind');
  if (!approvalId) return null;
  return { approvalId, kind: kind ?? 'approval', params: record.params };
}

export function readPendingRequest(data: unknown): ApprovalEvent | null {
  const record = asRecord(data);
  if (!record) return null;
  const method = readString(record, 'method');
  if (
    method !== 'item/commandExecution/requestApproval' &&
    method !== 'item/fileChange/requestApproval' &&
    method !== 'session/request_permission'
  ) {
    return null;
  }
  const rawId = record.id;
  if (typeof rawId !== 'string' && typeof rawId !== 'number') return null;
  return {
    approvalId: String(rawId),
    kind: method,
    params: record.params,
  };
}

export function readAcpConfigOptions(data: unknown): AcpConfigOption[] | null {
  const record = asRecord(data);
  const values = record?.configOptions;
  if (!Array.isArray(values)) return null;
  return values.flatMap((entry) => {
    const option = asRecord(entry);
    if (!option) return [];
    const id = readString(option, 'id');
    const name = readString(option, 'name');
    if (!id || !name) return [];
    const type = readString(option, 'type') === 'boolean' ? 'boolean' : 'select';
    const rawOptions = Array.isArray(option.options) ? option.options : [];
    return [
      {
        id,
        name,
        description: readString(option, 'description'),
        category: readString(option, 'category'),
        type,
        currentValue:
          type === 'boolean' ? option.currentValue === true : String(option.currentValue ?? ''),
        options:
          type === 'select'
            ? rawOptions.flatMap((candidate) => {
                const value = asRecord(candidate);
                const optionValue = value ? readString(value, 'value') : null;
                const optionName = value ? readString(value, 'name') : null;
                return optionValue && optionName
                  ? [
                      {
                        value: optionValue,
                        name: optionName,
                        description: value ? readString(value, 'description') : null,
                      },
                    ]
                  : [];
              })
            : null,
      },
    ];
  });
}

export function isRunningStatus(status: string): boolean {
  return /run|inprogress|active/i.test(status);
}

export function archiveToggleBlockedReason(
  session: SessionSummary,
  archived: boolean,
): string | null {
  return archived ? null : unarchiveBlockedReason(session);
}

export function latestRunningTurn(turns: Turn[]): Turn | null {
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index];
    if (!turn) continue;
    if (isRunningStatus(turn.status) && turn.startedAt) return turn;
  }
  return null;
}

export function lastRunningTurnView(turns: TurnView[]): TurnView | null {
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index];
    if (turn && isRunningStatus(turn.status)) return turn;
  }
  return null;
}

export function messageOf(cause: unknown, fallback: string): string {
  if (
    cause instanceof ApiError &&
    (cause.code === 'path_unverified' ||
      cause.code === 'path_mapping_missing' ||
      cause.code === 'path_outside_scope' ||
      cause.code === 'host_offline' ||
      cause.code === 'invalid_path' ||
      cause.code === 'platform_unknown' ||
      cause.code === 'platform_unsupported')
  ) {
    return localizedWorkspaceError(cause, tNow);
  }
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}
