import type { ConnectionState } from './types';
import type {
  GatewaySourceError,
  GatewayStreamOpenInput,
  GatewayStreamSubscription,
} from './gatewaySource';

export interface ActiveGatewayStreamInvalidation {
  readonly connectionId: string;
  readonly notify: (error: GatewaySourceError) => void;
}

export interface GatewayStreamBoundaryConnection {
  readonly state: Pick<ConnectionState, 'connectionId'>;
  openGatewayStream(input: GatewayStreamOpenInput): Promise<GatewayStreamSubscription>;
}

export async function openGatewaySourceStream(
  connection: GatewayStreamBoundaryConnection,
  activeInvalidations: Set<ActiveGatewayStreamInvalidation>,
  input: GatewayStreamOpenInput,
): Promise<GatewayStreamSubscription> {
  const ready = connection.state;
  const connectionId = ready.connectionId ?? 'not-ready';
  let notified = false;
  let removed = false;
  let entry: ActiveGatewayStreamInvalidation;
  const removeEntry = (): void => {
    if (removed) return;
    removed = true;
    activeInvalidations.delete(entry);
  };
  const notify = (error: GatewaySourceError): void => {
    if (notified) return;
    notified = true;
    removeEntry();
    try {
      input.onInvalidated?.(error);
    } catch {
      // Consumer invalidation cannot break connection cleanup.
    }
  };
  entry = { connectionId, notify };
  activeInvalidations.add(entry);
  try {
    const subscription = await connection.openGatewayStream({
      ...input,
      onEvent: async (event) => {
        if (event.kind === 'closed' || event.kind === 'resync-required') {
          removeEntry();
        }
        await input.onEvent(event);
      },
      onInvalidated: notify,
    });
    return Object.freeze({
      subscriptionId: subscription.subscriptionId,
      topic: subscription.topic,
      mode: subscription.mode,
      initialCursor: subscription.initialCursor,
      get closed() {
        return subscription.closed;
      },
      ack: (cursor: Parameters<GatewayStreamSubscription['ack']>[0]) =>
        subscription.ack(cursor),
      close: async () => {
        removeEntry();
        await subscription.close();
      },
    });
  } catch (error) {
    removeEntry();
    throw error;
  }
}
