import type {
  SessionGatewaySubscription,
  SessionStageGatewayClient,
} from './types';
import type { StreamCursor } from '@sovrel/mobile-contracts';
import { DeferredStreamAck } from '../../shared/deferredStreamAck';

interface GatewayStreamCursor {
  readonly streamId: string;
  readonly epoch: string;
  readonly seq: number;
}

type GatewayStreamEvent =
  | {
      readonly kind: 'snapshot';
      readonly page: unknown;
      readonly final: boolean;
      readonly cursor: GatewayStreamCursor;
    }
  | {
      readonly kind: 'delta';
      readonly delta: unknown;
      readonly cursor: GatewayStreamCursor;
    }
  | {
      readonly kind: 'resync-required';
      readonly reason:
        | 'epoch_changed'
        | 'cursor_expired'
        | 'cursor_ahead'
        | 'buffer_overrun'
        | 'schema_changed'
        | 'server_reset';
      readonly nextCursor?: GatewayStreamCursor;
    }
  | { readonly kind: 'closed'; readonly reason: string };

interface GatewayStreamSubscription {
  readonly subscriptionId: string;
  ack(cursor: GatewayStreamCursor): Promise<void>;
  close(): Promise<void>;
}

interface RealReadyGatewayTransport {
  request(
    method: string,
    params: Readonly<Record<string, unknown>>,
  ): Promise<unknown>;
  openStream(input: {
    readonly method: string;
    readonly params: Readonly<Record<string, unknown>>;
    readonly onEvent: (event: GatewayStreamEvent) => void | Promise<void>;
    readonly onInvalidated?: (error: unknown) => void;
  }): Promise<GatewayStreamSubscription>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseTransport(source: unknown): RealReadyGatewayTransport {
  if (
    !isRecord(source) ||
    source.mode !== 'real-ready' ||
    typeof source.request !== 'function' ||
    typeof source.openStream !== 'function'
  ) {
    throw new Error('real_gateway_source_unavailable');
  }
  return source as unknown as RealReadyGatewayTransport;
}

function streamEnvelope(
  subscriptionId: string,
  event: GatewayStreamEvent,
): unknown {
  if (event.kind === 'snapshot') {
    return {
      v: 1,
      type: 'stream',
      subscriptionId,
      topic: 'session.transcript',
      event: {
        kind: 'snapshot',
        page: event.page,
        final: event.final,
        cursor: event.cursor,
      },
      ackRequired: true,
    };
  }
  if (event.kind === 'delta') {
    return {
      v: 1,
      type: 'stream',
      subscriptionId,
      topic: 'session.transcript',
      event: { kind: 'delta', delta: event.delta, cursor: event.cursor },
      ackRequired: true,
    };
  }
  if (event.kind === 'resync-required') {
    return {
      v: 1,
      type: 'stream',
      subscriptionId,
      topic: 'session.transcript',
      event: {
        kind: 'resync_required',
        reason: event.reason,
        ...(event.nextCursor ? { nextCursor: event.nextCursor } : {}),
      },
      ackRequired: false,
    };
  }
  return {
    v: 1,
    type: 'stream',
    subscriptionId,
    topic: 'session.transcript',
    event: { kind: 'closed', reason: event.reason },
    ackRequired: false,
  };
}

export function createRealSessionGatewayClient(
  source: unknown,
): SessionStageGatewayClient {
  const transport = parseTransport(source);
  return {
    async fetchSnapshot(input) {
      return transport.request('sessions.snapshot', {
        sessionId: input.sessionId,
      });
    },
    async loadOlder(input) {
      return transport.request('sessions.history', {
        sessionId: input.sessionId,
        pageToken: input.pageToken,
      });
    },
    async subscribe(input) {
      const queued: GatewayStreamEvent[] = [];
      let subscription: SessionGatewaySubscription | null = null;
      let closed = false;
      let released = false;
      let deliverEvent: (event: GatewayStreamEvent) => void | Promise<void> = (event) => {
        if (closed) return;
        queued.push(event);
      };
      const opened = await transport.openStream({
        method: 'sessions.follow',
        params: {
          topic: 'session.transcript',
          target: { kind: 'session', id: input.sessionId },
          fromCursor: input.cursor,
          pageLimit: 50,
        },
        onEvent: (event) => deliverEvent(event),
        onInvalidated: () => input.onDisconnect(),
      });
      const deferredAck = new DeferredStreamAck<StreamCursor>((cursor) =>
        opened.ack(cursor),
      );
      deliverEvent = (event) => {
        if (closed) return undefined;
        if (released && subscription) {
          return deferredAck.deliver(() =>
            input.onEvent(streamEnvelope(opened.subscriptionId, event)),
          );
        }
        queued.push(event);
        return undefined;
      };
      subscription = {
        subscriptionId: opened.subscriptionId,
        ack: (cursor: StreamCursor) => deferredAck.ack(cursor),
        close: async () => {
          if (closed) return;
          closed = true;
          deferredAck.close();
          queued.splice(0);
          await opened.close();
        },
      };
      setTimeout(() => {
        released = true;
        const subscriptionId = subscription?.subscriptionId ?? opened.subscriptionId;
        const pending = queued.splice(0);
        void (async () => {
          for (const event of pending) {
            if (closed) break;
            await deferredAck.deliver(() =>
              input.onEvent(streamEnvelope(subscriptionId, event)),
            );
          }
        })().catch(() => {});
      }, 0);
      return subscription;
    },
  };
}
