import { useEffect } from 'react';
import { api, type Host, type SessionSummary } from '../../lib/api';
import { normalizeTimestamp } from '../../lib/format';
import { latestRunningTurn, sessionKey } from './sessionEvents';

export function mergeIndexedRunningStarts(
  current: Map<string, number | null>,
  sessionsByHost: Map<string, SessionSummary[]>,
): Map<string, number | null> {
  const merged = new Map(current);
  for (const [hostId, sessions] of sessionsByHost) {
    for (const item of sessions) {
      if (
        item.status === 'running' &&
        (!item.provider || item.provider === 'codex') &&
        !merged.has(sessionKey(hostId, item.id))
      ) {
        merged.set(sessionKey(hostId, item.id), normalizeTimestamp(item.updatedAt));
      }
    }
  }
  return merged;
}

export function useRunningStartBackfill(
  hosts: Host[],
  sessionsByHost: Map<string, SessionSummary[]>,
  setRunningStarts: (
    update: (
      current: Map<string, number | null>,
    ) => Map<string, number | null>,
  ) => void,
) {
  useEffect(() => {
    if (hosts.length === 0) return;
    const running = [...sessionsByHost.entries()].flatMap(([hostId, sessions]) =>
      sessions
        .filter(
          (item) =>
            item.status === 'running' &&
            (!item.provider || item.provider === 'codex'),
        )
        .slice(0, 2)
        .map((item) => ({ hostId, sessionId: item.id })),
    );
    if (running.length === 0) return;

    void Promise.all(
      running.map(async ({ hostId, sessionId }) => {
        try {
          const detail = await api.session(hostId, sessionId, { turns: 2 });
          const turn = latestRunningTurn(detail.turns);
          return {
            key: sessionKey(hostId, sessionId),
            startedAt: normalizeTimestamp(turn?.startedAt),
          };
        } catch {
          return { key: sessionKey(hostId, sessionId), startedAt: null };
        }
      }),
    ).then((results) => {
      setRunningStarts((current) => {
        const merged = new Map(current);
        for (const result of results) {
          if (result.startedAt !== null) merged.set(result.key, result.startedAt);
        }
        return merged;
      });
    });
  }, [hosts, sessionsByHost]);
}
