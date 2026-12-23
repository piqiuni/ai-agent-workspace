import { gatewayIdentityKey, type GatewayIdentity } from '../work/gatewayIdentity';
import {
  INITIAL_SESSION_STAGE_STATE,
  MAX_SESSION_ITEMS,
  type SessionDelta,
  type SessionHistoryPage,
  type SessionSnapshot,
  type SessionStageErrorCode,
  type SessionStageState,
} from './types';
import { parseSessionSnapshot } from './validation';

export function createInitialSessionState(
  identity: GatewayIdentity | null,
  sessionId: string | null,
): SessionStageState {
  return Object.freeze({
    ...INITIAL_SESSION_STAGE_STATE,
    identity,
    scopeKey: gatewayIdentityKey(identity),
    sessionId,
  });
}

export function snapshotToState(
  value: unknown,
  expectedSessionId: string,
  identity: GatewayIdentity | null,
): SessionStageState | null {
  const snapshot = parseSessionSnapshot(value, expectedSessionId);
  return snapshot ? sessionSnapshotToState(snapshot, identity) : null;
}

export function sessionSnapshotToState(
  snapshot: SessionSnapshot,
  identity: GatewayIdentity | null,
): SessionStageState {
  return Object.freeze({
    phase: snapshot.items.length > 0 ? 'ready' : 'empty',
    identity,
    scopeKey: gatewayIdentityKey(identity),
    sessionId: snapshot.sessionId,
    items: snapshot.items,
    cursor: snapshot.cursor,
    olderPageToken: snapshot.olderPageToken,
    loadingOlder: false,
    errorCode: null,
    historyErrorCode: null,
    cached: false,
    revision: 1,
  });
}

export function snapshotEventToState(
  value: unknown,
  expectedSessionId: string,
  identity: GatewayIdentity | null,
): SessionStageState | null {
  return snapshotToState(value, expectedSessionId, identity);
}

export function applySessionDelta(
  state: SessionStageState,
  delta: SessionDelta,
): {
  readonly state: SessionStageState;
  readonly errorCode: SessionStageErrorCode | null;
} {
  if (!state.cursor || !state.sessionId) {
    return { state, errorCode: 'malformed_event' };
  }
  let items = state.items;
  if (delta.kind === 'item.upsert') {
    const exists = items.some((item) => item.id === delta.item.id);
    if (!exists && items.length >= MAX_SESSION_ITEMS) {
      return { state, errorCode: 'malformed_event' };
    }
    if (delta.beforeItemId === delta.item.id) {
      return { state, errorCode: 'malformed_event' };
    }
    const remaining = exists
      ? items.filter((item) => item.id !== delta.item.id)
      : items;
    if (delta.beforeItemId === null) {
      items = [...remaining, delta.item];
    } else {
      const beforeIndex = remaining.findIndex(
        (item) => item.id === delta.beforeItemId,
      );
      if (beforeIndex < 0) {
        return { state, errorCode: 'event_target_missing' };
      }
      items = [
        ...remaining.slice(0, beforeIndex),
        delta.item,
        ...remaining.slice(beforeIndex),
      ];
    }
  } else {
    if (!items.some((item) => item.id === delta.itemId)) {
      return { state, errorCode: 'event_target_missing' };
    }
    items = items.filter((item) => item.id !== delta.itemId);
  }
  return {
    state: Object.freeze({
      ...state,
      phase: items.length > 0 ? 'ready' : 'empty',
      items: Object.freeze(items),
      errorCode: null,
      cached: false,
      revision: state.revision + 1,
    }),
    errorCode: null,
  };
}

export function prependHistoryPage(
  state: SessionStageState,
  page: SessionHistoryPage,
): {
  readonly state: SessionStageState;
  readonly errorCode: SessionStageErrorCode | null;
} {
  if (!state.sessionId || page.sessionId !== state.sessionId) {
    return { state, errorCode: 'history_failed' };
  }
  const existingIds = new Set(state.items.map((item) => item.id));
  const newItems = page.items.filter((item) => !existingIds.has(item.id));
  if (newItems.length === 0 && page.olderPageToken === state.olderPageToken) {
    return { state, errorCode: 'history_no_progress' };
  }
  if (state.items.length + newItems.length > MAX_SESSION_ITEMS) {
    return { state, errorCode: 'history_limit_reached' };
  }
  const items = Object.freeze([...newItems, ...state.items]);
  return {
    state: Object.freeze({
      ...state,
      phase: items.length > 0 ? 'ready' : 'empty',
      items,
      olderPageToken: page.olderPageToken,
      loadingOlder: false,
      historyErrorCode: null,
      revision: state.revision + 1,
    }),
    errorCode: null,
  };
}

export function canLoadOlder(state: SessionStageState): boolean {
  return (
    state.olderPageToken !== null &&
    !state.loadingOlder &&
    state.items.length < MAX_SESSION_ITEMS &&
    (state.phase === 'ready' || state.phase === 'empty')
  );
}
