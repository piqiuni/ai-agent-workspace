import type {
  WorkCursor,
  WorkGatewayClient,
  WorkGatewaySubscription,
  WorkResyncReason,
} from './types';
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
      readonly reason: WorkResyncReason;
      readonly nextCursor?: GatewayStreamCursor;
    }
  | { readonly kind: 'closed'; readonly reason: string };

interface GatewayStreamSubscription {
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

function workEventFromDelta(
  event: Extract<GatewayStreamEvent, { readonly kind: 'delta' }>,
): unknown {
  if (!isRecord(event.delta)) return null;
  return {
    ...event.delta,
    streamId: event.cursor.streamId,
    epoch: event.cursor.epoch,
    seq: event.cursor.seq,
  };
}

export function createRealWorkGatewayClient(source: unknown): WorkGatewayClient {
  const transport = parseTransport(source);
  return {
    async fetchSnapshot() {
      return transport.request('sessions.work.snapshot', {});
    },
    async subscribe(input) {
      const queued: unknown[] = [];
      let subscription: WorkGatewaySubscription | null = null;
      let closed = false;
      let released = false;
      let deliverEvent: (event: unknown) => void | Promise<void> = (event) => {
        if (closed) return;
        queued.push(event);
      };
      const opened = await transport.openStream({
        method: 'sessions.work.follow',
        params: {
          topic: 'work.overview',
          fromCursor: input.cursor,
          pageLimit: 50,
        },
        onEvent: (event) => {
          if (event.kind === 'delta') {
            return deliverEvent(workEventFromDelta(event));
          }
          if (event.kind === 'resync-required') {
            if (input.onResync) input.onResync(event.reason);
            else input.onDisconnect();
            return undefined;
          }
          if (event.kind === 'snapshot') {
            if (input.onResync) input.onResync('server_reset');
            else input.onDisconnect();
            return undefined;
          }
          input.onDisconnect();
          return undefined;
        },
        onInvalidated: () => input.onDisconnect(),
      });
      const deferredAck = new DeferredStreamAck<WorkCursor>((cursor) =>
        opened.ack(cursor),
      );
      deliverEvent = (event) => {
        if (closed) return undefined;
        if (released && subscription) {
          return deferredAck.deliver(() => input.onEvent(event));
        }
        queued.push(event);
        return undefined;
      };
      // Events arriving before the controller stores this subscription wait
      // for the next task, after the caller's await continuation.
      subscription = {
        ack: (cursor: WorkCursor) => deferredAck.ack(cursor),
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
        const pending = queued.splice(0);
        void (async () => {
          for (const event of pending) {
            if (closed) break;
            await deferredAck.deliver(() => input.onEvent(event));
          }
        })().catch(() => {});
      }, 0);
      return subscription;
    },
  };
}
