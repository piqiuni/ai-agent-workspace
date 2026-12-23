import type { ArtifactGatewayClient } from '../artifacts/types';
import type {
  RunsCursor,
  RunsGatewayClient,
  RunsGatewaySubscription,
  RunsResyncReason,
} from './types';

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
      readonly reason: RunsResyncReason;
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

const RUNS_STREAM_ID = 'runs.overview';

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

function eventFromDelta(
  delta: unknown,
  cursor: GatewayStreamCursor,
): unknown {
  if (!isRecord(delta)) return null;
  return {
    ...delta,
    epoch: cursor.epoch,
    sequence: cursor.seq,
  };
}

export function createRealRunsGatewayClient(source: unknown): RunsGatewayClient {
  const transport = parseTransport(source);
  return {
    async fetchSnapshot() {
      return transport.request('runs.snapshot', {});
    },
    async subscribe(input) {
      const queued: unknown[] = [];
      let subscription: RunsGatewaySubscription | null = null;
      let closed = false;
      let released = false;
      let deliverEvent: (event: unknown) => void | Promise<void> = (event) => {
        if (!closed) queued.push(event);
      };
      const opened = await transport.openStream({
        method: 'runs.follow',
        params: {
          topic: 'runs.overview',
          fromCursor: {
            streamId: RUNS_STREAM_ID,
            epoch: input.cursor.epoch,
            seq: input.cursor.sequence,
          },
          pageLimit: 50,
        },
        onEvent: (event) => {
          if (event.kind === 'delta') {
            return deliverEvent(eventFromDelta(event.delta, event.cursor));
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
          input.onDisconnect({ code: event.reason });
          return undefined;
        },
        onInvalidated: (error) => input.onDisconnect(error),
      });
      deliverEvent = (event) => {
        if (closed) return undefined;
        if (released && subscription) return input.onEvent(event);
        queued.push(event);
        return undefined;
      };
      subscription = {
        ack: (cursor: RunsCursor) =>
          opened.ack({
            streamId: RUNS_STREAM_ID,
            epoch: cursor.epoch,
            seq: cursor.sequence,
          }),
        close: async () => {
          if (closed) return;
          closed = true;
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
            await input.onEvent(event);
          }
        })().catch(() => {});
      }, 0);
      return subscription;
    },
  };
}

export function createRealRunsArtifactGatewayClient(
  source: unknown,
  taskId: string,
): ArtifactGatewayClient {
  const transport = parseTransport(source);
  return {
    async readSnapshot(input) {
      return transport.request('runs.artifacts', {
        taskId,
        sessionId: input.sessionId,
      });
    },
  };
}
