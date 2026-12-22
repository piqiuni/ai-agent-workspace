import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  type PropsWithChildren,
} from 'react';
import { useGatewayConnection } from './ConnectionProvider';
import { useAppShell } from '../../state/AppShellContext';
import {
  deriveGatewaySource,
  GatewaySourceInvalidationHub,
  type GatewaySource,
  type GatewaySourceConnection,
  type GatewaySourceError,
  type GatewaySourceTrustedCacheScope,
  type GatewayStreamOpenInput,
  type GatewayStreamSubscription,
} from './gatewaySource';
import { gatewaySourceInvalidationForTransition } from './gatewaySourceTransitions';

const GatewaySourceContext = createContext<GatewaySource | null>(null);

interface ActiveStreamInvalidation {
  readonly connectionId: string;
  readonly notify: (error: GatewaySourceError) => void;
}

export function GatewaySourceProvider({ children }: PropsWithChildren) {
  const connection = useGatewayConnection();
  const { demoPreviewEnabled, setDemoPreviewEnabled } = useAppShell();
  const invalidationRef = useRef(new GatewaySourceInvalidationHub());
  const activeInvalidationsRef = useRef(new Set<ActiveStreamInvalidation>());
  const previousReadyRef = useRef<GatewaySourceConnection | null>(null);
  const retainedCacheScopeRef = useRef<GatewaySourceTrustedCacheScope | null>(null);

  useEffect(() => {
    if (
      demoPreviewEnabled &&
      (connection.records.length > 0 ||
        connection.selectedRecord !== null ||
        connection.pairingStatus !== 'idle')
    ) {
      setDemoPreviewEnabled(false);
    }
  }, [
    connection.pairingStatus,
    connection.records.length,
    connection.selectedRecord,
    demoPreviewEnabled,
    setDemoPreviewEnabled,
  ]);

  const openStream = useCallback(
    async (input: GatewayStreamOpenInput): Promise<GatewayStreamSubscription> => {
      const ready = connection.state;
      const connectionId = ready.connectionId ?? 'not-ready';
      let notified = false;
      let removed = false;
      let entry: ActiveStreamInvalidation;
      const removeEntry = (): void => {
        if (removed) return;
        removed = true;
        activeInvalidationsRef.current.delete(entry);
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
      activeInvalidationsRef.current.add(entry);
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
    },
    [connection.openGatewayStream, connection.state],
  );

  const source = useMemo(
    () =>
      deriveGatewaySource(
        {
          recordsLoaded: connection.recordsLoaded,
          metadataStorageState: connection.metadataStorageState,
          selectedRecord: connection.selectedRecord,
          connection: connection.state,
          pairingStatus: connection.pairingStatus,
          pairingError: connection.pairingError,
          pairingView: connection.pairingView,
          pairingFailureView: connection.pairingFailureView,
          demoSelected: demoPreviewEnabled,
          retainedCacheScope: retainedCacheScopeRef.current,
        },
        {
          invalidation: invalidationRef.current,
          request: connection.requestGateway,
          openStream,
        },
      ),
    [
      connection.metadataStorageState,
      connection.openGatewayStream,
      connection.pairingError,
      connection.pairingFailureView,
      connection.pairingStatus,
      connection.pairingView,
      connection.recordsLoaded,
      connection.requestGateway,
      connection.selectedRecord,
      connection.state,
      demoPreviewEnabled,
      openStream,
    ],
  );

  useEffect(() => {
    const previous = previousReadyRef.current;
    const current = source.mode === 'real-ready' ? source.connection : null;
    if (previous) {
      const event = gatewaySourceInvalidationForTransition(previous, source);
      if (event) {
        invalidationRef.current.emit(event);
        for (const entry of [...activeInvalidationsRef.current]) {
          if (entry.connectionId === previous.connectionId) entry.notify(event.error);
        }
      }
    }
    previousReadyRef.current = current;
    retainedCacheScopeRef.current =
      source.cacheScope.kind === 'trusted-read-only' ? source.cacheScope : null;
  }, [source]);

  return (
    <GatewaySourceContext.Provider value={source}>
      {children}
    </GatewaySourceContext.Provider>
  );
}

export function useGatewaySource(): GatewaySource {
  const value = useContext(GatewaySourceContext);
  if (!value) {
    throw new Error('useGatewaySource must be used inside GatewaySourceProvider');
  }
  return value;
}
