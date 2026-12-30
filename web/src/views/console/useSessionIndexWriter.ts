import {
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import {
  api,
  type AgySwarmSummary,
  type SessionStatus,
  type SessionSummary,
} from '../../lib/api';
import { loadReadMap, saveReadMap, sessionKey } from './sessionEvents';
import { normalizeSessionOwnership } from '../../lib/readonlySession';
import { normalizeTimestamp } from '../../lib/format';
import { isGenericSessionTitle } from './streamSessionSummary';

export interface SessionIndexWriter {
  readMap: Record<string, number>;
  markReadSession: (key: string) => void;
  markIndexedSessionRead: (hostId: string, indexed: SessionSummary) => void;
  patchSessionStatus: (
    hostId: string,
    sessionId: string,
    status: SessionStatus,
  ) => void;
  patchSessionSummary: (
    hostId: string,
    sessionId: string,
    next: SessionSummary,
  ) => void;
  patchSessionSwarmSummary: (
    hostId: string,
    sessionId: string,
    swarmSummary: AgySwarmSummary | null,
  ) => void;
}

export function useSessionIndexWriter({
  setSessionsByHost,
  setKnownSessionsByHost,
}: {
  setSessionsByHost: Dispatch<
    SetStateAction<Map<string, SessionSummary[]>>
  >;
  setKnownSessionsByHost: Dispatch<SetStateAction<Map<string, SessionSummary[]>>>;
}): SessionIndexWriter {
  const [readMap, setReadMap] = useState<Record<string, number>>(loadReadMap);
  const updateIndexes = (patch: (current: Map<string, SessionSummary[]>) => Map<string, SessionSummary[]>) => {
    setSessionsByHost(patch);
    setKnownSessionsByHost(patch);
  };

  const markReadSession = (key: string) => {
    const stamp = Date.now();
    setReadMap((current) => {
      if ((current[key] ?? 0) >= stamp - 500) return current;
      const next = { ...current, [key]: stamp };
      saveReadMap(next);
      return next;
    });
  };

  const markIndexedSessionRead = (hostId: string, indexed: SessionSummary) => {
    const providerId =
      indexed.provider ??
      (indexed.id.startsWith('agy:')
        ? 'agy'
        : indexed.id.startsWith('claude:')
          ? 'claude-code'
          : 'codex');
    const nativeId =
      indexed.nativeId ??
      (providerId === 'agy'
        ? indexed.id.replace(/^agy:/, '')
        : providerId === 'claude-code'
          ? indexed.id.replace(/^claude:/, '')
          : indexed.id);
    markReadSession(sessionKey(hostId, indexed.id));
    void api
      .updateSessionState({
        provider: providerId,
        hostId,
        nativeId,
        identityKey: indexed.identityKey,
        readThroughAt: indexed.updatedAt ?? Date.now(),
      })
      .then(() => {
        updateIndexes((current) => {
          const sessions = current.get(hostId);
          if (!sessions) return current;
          const next = new Map(current);
          next.set(
            hostId,
            sessions.map((entry) =>
              entry.id === indexed.id
                ? { ...entry, unread: false, markedUnread: false }
                : entry,
            ),
          );
          return next;
        });
      })
      .catch(() => {
        /* local read state remains available if the Hub is temporarily offline */
      });
  };

  const patchSessionStatus = (
    hostId: string,
    sessionId: string,
    status: SessionStatus,
  ) => {
    updateIndexes((current) => {
      const list = current.get(hostId);
      if (!list) return current;
      if (!list.some((entry) => entry.id === sessionId && entry.status !== status)) {
        return current;
      }
      const next = new Map(current);
      next.set(
        hostId,
        list.map((entry) => (entry.id === sessionId ? normalizeSessionOwnership({ ...entry, status }) : entry)),
      );
      return next;
    });
  };

  const patchSessionSummary = (
    hostId: string,
    sessionId: string,
    next: SessionSummary,
  ) => {
    const applyPatch = (entry: SessionSummary) =>
      normalizeSessionOwnership({
        ...entry,
        title:
          entry.customTitle ||
          (!isGenericSessionTitle(next.title) || isGenericSessionTitle(entry.title)
            ? next.title
            : entry.title),
        preview: next.preview,
        model: next.model,
        status: next.status,
        updatedAt:
          Math.max(
            normalizeTimestamp(entry.updatedAt) ?? 0,
            normalizeTimestamp(next.updatedAt) ?? 0,
          ) || next.updatedAt || entry.updatedAt,
        externalBusy:
          next.externalBusy !== undefined ? next.externalBusy : entry.externalBusy,
        externalActivity:
          next.externalActivity !== undefined ? next.externalActivity : entry.externalActivity,
        liveOwner:
          next.liveOwner !== undefined ? next.liveOwner : entry.liveOwner,
        ownership:
          next.ownership !== undefined ? next.ownership : entry.ownership,
        lastTurnStatus:
          next.lastTurnStatus ?? entry.lastTurnStatus ?? null,
        swarmSummary:
          next.swarmSummary !== undefined
            ? next.swarmSummary
            : entry.swarmSummary,
      });
    setSessionsByHost((current) => {
      const list = current.get(hostId);
      if (!list?.some((entry) => entry.id === sessionId)) return current;
      const updated = new Map(current);
      updated.set(
        hostId,
        list.map((entry) => (entry.id === sessionId ? applyPatch(entry) : entry)),
      );
      return updated;
    });
    setKnownSessionsByHost((current) => {
      const list = current.get(hostId) ?? [];
      const updated = new Map(current);
      if (list.some((entry) => entry.id === sessionId)) {
        updated.set(
          hostId,
          list.map((entry) => (entry.id === sessionId ? applyPatch(entry) : entry)),
        );
      } else {
        updated.set(hostId, [...list, normalizeSessionOwnership({ ...next, hostId })]);
      }
      return updated;
    });
  };

  const patchSessionSwarmSummary = (
    hostId: string,
    sessionId: string,
    swarmSummary: AgySwarmSummary | null,
  ) => {
    updateIndexes((current) => {
      const list = current.get(hostId);
      if (!list || !list.some((entry) => entry.id === sessionId)) return current;
      const updated = new Map(current);
      updated.set(
        hostId,
        list.map((entry) =>
          entry.id === sessionId ? { ...entry, swarmSummary } : entry,
        ),
      );
      return updated;
    });
  };

  return {
    readMap,
    markReadSession,
    markIndexedSessionRead,
    patchSessionStatus,
    patchSessionSummary,
    patchSessionSwarmSummary,
  };
}
