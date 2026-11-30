import { connectEventStream, type StreamHandle, type StreamPhase } from './sse';

export const CODEX_OBSERVER_PROTOCOL = 'codex-app-server.v2' as const;
export const CODEX_OBSERVER_REPLAY_CAPACITY = 200;
const READ_METHODS = ['initialize', 'thread/list', 'thread/read', 'thread/loaded/list'] as const;
const OBSERVED_NOTIFICATIONS = ['turn/started', 'turn/completed', 'item/started', 'item/completed'] as const;
const WRITE_METHODS = ['thread/start', 'thread/fork', 'turn/start', 'turn/interrupt'] as const;
const OBSERVED_METHODS = new Set<string>(OBSERVED_NOTIFICATIONS);
const TURN_METHODS = new Set<string>(['turn/started', 'turn/completed']);
const ITEM_METHODS = new Set<string>(['item/started', 'item/completed']);

export interface CodexObserverDescriptor {
  hostId: string;
  descriptor: {
    version: typeof CODEX_OBSERVER_PROTOCOL;
    readMethods: readonly string[];
    observedNotifications: readonly string[];
    writeMethods: readonly string[];
    observationMode: 'read_only';
  };
  replay: 'bounded';
  replayCapacity: typeof CODEX_OBSERVER_REPLAY_CAPACITY;
  cursorScope: 'host-connection';
  replayStatus: 'initial' | 'replayed' | 'reset';
}

export type CodexObserverReplayResetReason =
  | 'invalid_cursor'
  | 'connection_replaced'
  | 'future_cursor'
  | 'buffer_overrun';

export interface CodexObservedEvent {
  protocol: typeof CODEX_OBSERVER_PROTOCOL;
  kind: 'turn' | 'item';
  method: 'turn/started' | 'turn/completed' | 'item/started' | 'item/completed';
  threadId: string;
  turnId: string;
  itemId: string | null;
  status: string;
  itemType: string | null;
  errorCode: string | null;
  error: string | null;
  at: number;
}

export interface ObserverActivity {
  threadId: string;
  turnId: string;
  status: string;
  itemType: string | null;
  error: string | null;
  at: number;
}

export interface CodexObserverCallbacks {
  onActivity(activity: ObserverActivity): void;
  onPhase?(phase: StreamPhase, attempt: number): void;
  onRejected?(reason: string): void;
  onReplayReset?(reason: CodexObserverReplayResetReason): void;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function equalTuple(value: unknown, expected: readonly string[]): boolean {
  return Array.isArray(value)
    && value.length === expected.length
    && value.every((entry, index) => entry === expected[index]);
}

export function isCodexObserverDescriptor(value: unknown): value is CodexObserverDescriptor {
  const root = record(value);
  const descriptor = record(root?.descriptor);
  const replayStatuses = new Set(['initial', 'replayed', 'reset']);
  return (
    typeof root?.hostId === 'string' &&
    descriptor?.version === CODEX_OBSERVER_PROTOCOL &&
    descriptor?.observationMode === 'read_only' &&
    equalTuple(descriptor.readMethods, READ_METHODS) &&
    equalTuple(descriptor.observedNotifications, OBSERVED_NOTIFICATIONS) &&
    equalTuple(descriptor.writeMethods, WRITE_METHODS) &&
    root?.replay === 'bounded' &&
    root?.replayCapacity === CODEX_OBSERVER_REPLAY_CAPACITY &&
    root?.cursorScope === 'host-connection' &&
    typeof root?.replayStatus === 'string' &&
    replayStatuses.has(root.replayStatus)
  );
}

function isObserverCursor(value: string | null): value is string {
  if (!value) return false;
  const match = /^([0-9a-f-]{36}):(0|[1-9]\d*)$/i.exec(value);
  return Boolean(match && Number.isSafeInteger(Number(match[2])));
}

function isReplayReset(value: unknown): value is { reason: CodexObserverReplayResetReason } {
  const root = record(value);
  return root?.reason === 'invalid_cursor'
    || root?.reason === 'connection_replaced'
    || root?.reason === 'future_cursor'
    || root?.reason === 'buffer_overrun';
}

export function isCodexObservedEvent(value: unknown): value is CodexObservedEvent {
  const event = record(value);
  const method = typeof event?.method === 'string' ? event.method : null;
  const kind = event?.kind;
  const itemId = event?.itemId;
  return (
    event?.protocol === CODEX_OBSERVER_PROTOCOL &&
    typeof method === 'string' &&
    OBSERVED_METHODS.has(method) &&
    ((kind === 'turn' && TURN_METHODS.has(method) && itemId === null)
      || (kind === 'item' && ITEM_METHODS.has(method) && typeof itemId === 'string')) &&
    typeof event.threadId === 'string' &&
    typeof event.turnId === 'string' &&
    typeof event.status === 'string' &&
    typeof event.at === 'number'
  );
}

export function projectObserverActivity(event: CodexObservedEvent): ObserverActivity {
  return {
    threadId: event.threadId,
    turnId: event.turnId,
    status: event.status,
    itemType: event.itemType,
    error: event.error,
    at: event.at,
  };
}

export function connectCodexObserver(
  hostId: string,
  callbacks: CodexObserverCallbacks,
  threadId?: string,
): StreamHandle {
  let accepted = false;
  const query = threadId ? `?threadId=${encodeURIComponent(threadId)}` : '';
  return connectEventStream(`/hosts/${encodeURIComponent(hostId)}/codex/observer${query}`, {
    onPhase(phase, attempt) {
      if (phase === 'connecting' || phase === 'retrying') accepted = false;
      callbacks.onPhase?.(phase, attempt);
    },
    onEvent(event, data, eventId) {
      if (event === 'observer-descriptor') {
        if (accepted || !isCodexObserverDescriptor(data) || data.hostId !== hostId) {
          callbacks.onRejected?.('observer descriptor rejected');
          return;
        }
        accepted = true;
        return;
      }
      if (event === 'observer-reset') {
        if (!accepted || !isReplayReset(data) || !isObserverCursor(eventId)) {
          callbacks.onRejected?.('observer reset rejected');
          return;
        }
        callbacks.onReplayReset?.(data.reason);
        return;
      }
      if (event !== 'codex-observed') return;
      if (!accepted) {
        callbacks.onRejected?.('observer event received before descriptor');
        return;
      }
      if (!isCodexObservedEvent(data) || !isObserverCursor(eventId)) {
        callbacks.onRejected?.('observer event rejected');
        return;
      }
      callbacks.onActivity(projectObserverActivity(data));
    },
  });
}
