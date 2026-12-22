import type { ScenarioId } from '../../domain/types';
import type { StreamCursor } from '@sovrel/mobile-contracts';
import type {
  SessionGatewaySubscription,
  SessionHistoryPage,
  SessionSnapshot,
  SessionStageGatewayClient,
  SessionTranscriptItem,
} from './types';

const FIXTURE_SUBSCRIPTION_ID = '11111111-1111-4111-8111-111111111111';
const FIXTURE_PAGE_ONE = 'fixture-page-1';
const FIXTURE_PAGE_TWO = 'fixture-page-2';

function fixtureCursor(sessionId: string): StreamCursor {
  return Object.freeze({
    streamId: `session.transcript:${sessionId}`,
    epoch: 'fixture-session-v1',
    seq: 12,
  });
}

function fixtureWindow(sessionId: string): readonly SessionTranscriptItem[] {
  return Object.freeze([
    Object.freeze({
      id: `${sessionId}-user-1`,
      kind: 'message' as const,
      role: 'user' as const,
      authorLabel: 'You',
      timeLabel: '22:18',
      blocks: Object.freeze([
        Object.freeze({
          kind: 'text' as const,
          text: 'Add a resumable session stage that keeps the latest transcript visible while the Gateway reconnects.',
        }),
      ]),
    }),
    Object.freeze({
      id: `${sessionId}-assistant-1`,
      kind: 'message' as const,
      role: 'assistant' as const,
      authorLabel: 'Codex',
      timeLabel: '22:19',
      blocks: Object.freeze([
        Object.freeze({
          kind: 'text' as const,
          text: 'The stage consumes a validated snapshot, applies only contiguous deltas, and resyncs from a fresh snapshot when a gap or epoch change is detected.',
        }),
        Object.freeze({
          kind: 'code' as const,
          language: 'ts',
          code: [
            'cursor = { streamId, epoch, seq }',
            'ack(cursor) only after an accepted frame',
          ].join('\n'),
        }),
      ]),
    }),
    Object.freeze({
      id: `${sessionId}-reasoning-1`,
      kind: 'reasoning' as const,
      authorLabel: 'Codex',
      timeLabel: '22:19',
      title: 'Projection notes',
      blocks: Object.freeze([
        Object.freeze({
          kind: 'text' as const,
          text: 'Keep the last confirmed window visible during recovery, but never treat a partial page or rejected delta as current.',
        }),
      ]),
    }),
    Object.freeze({
      id: `${sessionId}-tool-1`,
      kind: 'tool' as const,
      authorLabel: 'Codex',
      timeLabel: '22:20',
      toolName: 'read_file',
      summary: 'Inspect ADR 0037 and ADR 0038 for the session recovery contract',
      status: 'completed' as const,
      output: Object.freeze([
        Object.freeze({
          kind: 'diff' as const,
          label: 'Session stream recovery',
          lines: Object.freeze([
            Object.freeze({ kind: 'context' as const, text: '  snapshot -> cursor' }),
            Object.freeze({ kind: 'added' as const, text: '+ delta -> contiguous cursor -> ack' }),
            Object.freeze({
              kind: 'removed' as const,
              text: '- treat any event as authoritative without validation',
            }),
          ]),
        }),
      ]),
    }),
    Object.freeze({
      id: `${sessionId}-assistant-2`,
      kind: 'message' as const,
      role: 'assistant' as const,
      authorLabel: 'Codex',
      timeLabel: '22:21',
      blocks: Object.freeze([
        Object.freeze({
          kind: 'text' as const,
          text: 'The transcript window is ready. Earlier history remains behind a separate page token and live updates stay attached to the stream cursor.',
        }),
        Object.freeze({
          kind: 'media' as const,
          mediaId: `${sessionId}-media-1`,
          mediaKind: 'image' as const,
          label: 'Session summary preview',
          detail: 'Opaque media reference; local paths stay on Windows.',
        }),
      ]),
    }),
  ]);
}

function olderItems(sessionId: string, page: number): readonly SessionTranscriptItem[] {
  const base = `older-${sessionId}-${page}`;
  return Object.freeze([
    Object.freeze({
      id: `${base}-user`,
      kind: 'message' as const,
      role: 'user' as const,
      authorLabel: 'You',
      timeLabel: `${20 - page}:12`,
      blocks: Object.freeze([
        Object.freeze({
          kind: 'text' as const,
          text: `Earlier session context ${page}.`,
        }),
      ]),
    }),
    Object.freeze({
      id: `${base}-assistant`,
      kind: 'message' as const,
      role: 'assistant' as const,
      authorLabel: 'Codex',
      timeLabel: `${20 - page}:13`,
      blocks: Object.freeze([
        Object.freeze({
          kind: 'text' as const,
          text: 'Earlier assistant result retained for backward paging.',
        }),
      ]),
    }),
  ]);
}

function snapshotFor(sessionId: string, scenarioId: ScenarioId): SessionSnapshot {
  if (scenarioId === 'empty') {
    return Object.freeze({
      sessionId,
      cursor: fixtureCursor(sessionId),
      items: Object.freeze([]),
      olderPageToken: null,
    });
  }
  return Object.freeze({
    sessionId,
    cursor: fixtureCursor(sessionId),
    items: fixtureWindow(sessionId),
    olderPageToken: FIXTURE_PAGE_ONE,
  });
}

export function createFixtureSessionGateway(
  scenarioId: ScenarioId,
): SessionStageGatewayClient {
  return {
    fetchSnapshot({ sessionId }) {
      if (scenarioId === 'loading') {
        return new Promise<SessionSnapshot>(() => undefined);
      }
      if (scenarioId === 'error') {
        return Promise.reject(
          Object.assign(new Error('session snapshot failed'), { code: 'snapshot_failed' }),
        );
      }
      return Promise.resolve(snapshotFor(sessionId, scenarioId));
    },
    loadOlder({ sessionId, pageToken }) {
      if (scenarioId === 'error' || scenarioId === 'loading') {
        return Promise.reject(
          Object.assign(new Error('history unavailable'), { code: 'history_failed' }),
        );
      }
      if (pageToken === FIXTURE_PAGE_ONE) {
        return Promise.resolve<SessionHistoryPage>({
          sessionId,
          items: olderItems(sessionId, 1),
          olderPageToken: FIXTURE_PAGE_TWO,
        });
      }
      if (pageToken === FIXTURE_PAGE_TWO) {
        return Promise.resolve<SessionHistoryPage>({
          sessionId,
          items: olderItems(sessionId, 2),
          olderPageToken: null,
        });
      }
      return Promise.resolve<SessionHistoryPage>({
        sessionId,
        items: [],
        olderPageToken: null,
      });
    },
    subscribe() {
      if (scenarioId === 'offline') {
        return Promise.reject(
          Object.assign(new Error('transport offline'), { code: 'transport_offline' }),
        );
      }
      return Promise.resolve<SessionGatewaySubscription>({
        subscriptionId: FIXTURE_SUBSCRIPTION_ID,
        ack() {},
        close() {},
      });
    },
  };
}
