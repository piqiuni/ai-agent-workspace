import { useState } from 'react';

import type { UsageTrustedTpsMetrics } from '../../lib/api';
import {
  SessionProjectionStreamGuard,
  type ProjectionStreamResult,
} from '../../lib/sessionProjection';
import {
  createBrowserSessionTpsClock,
  SessionTpsProjection,
  type SessionTpsClock,
} from '../../lib/sessionTpsProjection';

export interface SessionProjectionTpsSession {
  onEvent: (event: string, value: unknown) => ProjectionStreamResult;
  canShowIdle: (turnId: string | null) => boolean;
  dispose: () => void;
}

export interface SessionProjectionTpsState {
  trustedTps: UsageTrustedTpsMetrics | null;
  open: (input: {
    userId?: string | null;
    hostId: string;
    sessionId: string;
    providerId?: string | null;
    clock?: SessionTpsClock;
  }) => SessionProjectionTpsSession;
}

export function useSessionProjectionTps(resetKey: string): SessionProjectionTpsState {
  const [lastSnapshot, setLastSnapshot] = useState<{
    key: string;
    metrics: UsageTrustedTpsMetrics;
  } | null>(null);

  const open = (input: {
    userId?: string | null;
    hostId: string;
    sessionId: string;
    providerId?: string | null;
    clock?: SessionTpsClock;
  }): SessionProjectionTpsSession => {
    const guard = new SessionProjectionStreamGuard({
      ...(input.userId ? { userId: input.userId } : {}),
      hostId: input.hostId,
      sessionId: input.sessionId,
      ...(input.providerId ? { providerId: input.providerId } : {}),
    });
    const projection = new SessionTpsProjection({
      identity: {
        userId: input.userId ?? null,
        hostId: input.hostId,
        sessionId: input.sessionId,
        providerId: input.providerId ?? null,
      },
      clock: input.clock ?? createBrowserSessionTpsClock(),
    });
    let active = true;
    let staleTimer: number | null = null;
    const clearStaleTimer = (): void => {
      if (staleTimer !== null && typeof window !== 'undefined') {
        window.clearTimeout(staleTimer);
      }
      staleTimer = null;
    };
    const accept = (envelopes: ProjectionStreamResult["envelopes"]): void => {
      let latest: UsageTrustedTpsMetrics | null = null;
      for (const envelope of envelopes) {
        const result = projection.accept(envelope);
        if (result.accepted) latest = result.metrics;
      }
      if (!latest || !active) return;
      setLastSnapshot({ key: resetKey, metrics: latest });
      clearStaleTimer();
      if (
        latest.display.state === 'available'
        && latest.scope !== 'terminal'
        && typeof window !== 'undefined'
      ) {
        staleTimer = window.setTimeout(() => {
          staleTimer = null;
          if (active) setLastSnapshot({ key: resetKey, metrics: projection.snapshot() });
        }, latest.display.staleAfterMs + 25);
      }
    };
    return {
      onEvent: (event, value) => {
        const result = guard.onEvent(event, value);
        if (result.accept && result.envelopes.length > 0) accept(result.envelopes);
        return result;
      },
      canShowIdle: (turnId) => guard.canShowIdle(turnId),
      dispose: () => {
        active = false;
        clearStaleTimer();
      },
    };
  };

  return {
    trustedTps: lastSnapshot?.key === resetKey ? lastSnapshot.metrics : null,
    open,
  };
}
