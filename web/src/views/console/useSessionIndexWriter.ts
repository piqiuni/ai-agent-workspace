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
}: {
  setSessionsByHost: Dispatch<
    SetStateAction<Map<string, SessionSummary[]>>
  >;
}): SessionIndexWriter {
  const [readMap, setReadMap] = useState<Record<string, number>>(loadReadMap);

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
        setSessionsByHost((current) => {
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
    setSessionsByHost((current) => {
      const list = current.get(hostId);
      if (!list) return current;
      if (!list.some((entry) => entry.id === sessionId && entry.status !== status)) {
        return current;
      }
      const next = new Map(current);
      next.set(
        hostId,
        list.map((entry) => (entry.id === sessionId ? { ...entry, status } : entry)),
      );
      return next;
    });
  };

  const patchSessionSummary = (
    hostId: string,
    sessionId: string,
    next: SessionSummary,
  ) => {
    setSessionsByHost((current) => {
      const list = current.get(hostId);
      if (!list) return current;
      const updated = new Map(current);
      updated.set(
        hostId,
        list.map((entry) =>
          entry.id === sessionId
            ? {
                ...entry,
                title: entry.customTitle || next.title,
                preview: next.preview,
                model: next.model,
                status: next.status,
                updatedAt: next.updatedAt,
                externalBusy:
                  next.externalBusy !== undefined ? next.externalBusy : entry.externalBusy,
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
              }
            : entry,
        ),
      );
      return updated;
    });
  };

  const patchSessionSwarmSummary = (
    hostId: string,
    sessionId: string,
    swarmSummary: AgySwarmSummary | null,
  ) => {
    setSessionsByHost((current) => {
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
