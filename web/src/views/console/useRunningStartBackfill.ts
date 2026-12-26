import { useEffect, useRef } from 'react';
import { api, type Host, type SessionSummary } from '../../lib/api';
import { normalizeTimestamp } from '../../lib/format';
import { latestRunningTurn, sessionKey } from './sessionEvents';

export const RUNNING_START_BACKFILL_RETRY_COOLDOWN_MS = 60_000;

export interface RunningBackfillRecord {
  at: number;
  resolved: boolean;
}

export interface RunningBackfillTarget {
  hostId: string;
  sessionId: string;
  key: string;
}

export function selectRunningBackfillTargets(
  sessionsByHost: ReadonlyMap<string, SessionSummary[]>,
  fetched: Map<string, RunningBackfillRecord>,
  inFlight: ReadonlySet<string>,
  now = Date.now(),
  retryCooldownMs = RUNNING_START_BACKFILL_RETRY_COOLDOWN_MS,
): RunningBackfillTarget[] {
  const running = [...sessionsByHost.entries()].flatMap(([hostId, sessions]) =>
    sessions
      .filter(
        (item) =>
          item.status === 'running' &&
          (!item.provider || item.provider === 'codex'),
      )
      .slice(0, 2)
      .map((item) => ({
        hostId,
        sessionId: item.id,
        key: sessionKey(hostId, item.id),
      })),
  );

  const activeKeys = new Set(running.map((entry) => entry.key));
  for (const key of fetched.keys()) {
    if (!activeKeys.has(key)) fetched.delete(key);
  }

  return running.filter((entry) => {
    if (inFlight.has(entry.key)) return false;
    const prev = fetched.get(entry.key);
    if (!prev) return true;
    return !prev.resolved && now - prev.at >= retryCooldownMs;
  });
}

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
  const fetchedRef = useRef<Map<string, RunningBackfillRecord>>(new Map());
  const inFlightRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (hosts.length === 0) return;
    const targets = selectRunningBackfillTargets(
      sessionsByHost,
      fetchedRef.current,
      inFlightRef.current,
    );
    if (targets.length === 0) return;

    let active = true;
    for (const target of targets) inFlightRef.current.add(target.key);

    void Promise.all(
      targets.map(async ({ hostId, sessionId, key }) => {
        try {
          const detail = await api.session(hostId, sessionId, { turns: 2 });
          const turn = latestRunningTurn(detail.turns);
          return { key, startedAt: normalizeTimestamp(turn?.startedAt) };
        } catch {
          return { key, startedAt: null };
        } finally {
          inFlightRef.current.delete(key);
        }
      }),
    ).then((results) => {
      const completedAt = Date.now();
      for (const result of results) {
        fetchedRef.current.set(result.key, {
          at: completedAt,
          resolved: result.startedAt !== null,
        });
      }
      if (!active) return;
      setRunningStarts((current) => {
        let changed = false;
        const merged = new Map(current);
        for (const result of results) {
          if (
            result.startedAt !== null &&
            merged.get(result.key) !== result.startedAt
          ) {
            merged.set(result.key, result.startedAt);
            changed = true;
          }
        }
        return changed ? merged : current;
      });
    });

    return () => {
      active = false;
    };
  }, [hosts, sessionsByHost, setRunningStarts]);
}
