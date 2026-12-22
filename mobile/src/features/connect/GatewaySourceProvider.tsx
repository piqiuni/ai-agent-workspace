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
import {
  deriveGatewaySource,
  GatewaySourceInvalidationHub,
  type GatewaySource,
  type GatewaySourceConnection,
  type GatewaySourceError,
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
  const invalidationRef = useRef(new GatewaySourceInvalidationHub());
  const activeInvalidationsRef = useRef(new Set<ActiveStreamInvalidation>());
  const previousReadyRef = useRef<GatewaySourceConnection | null>(null);

  const openStream = useCallback(
    async (input: GatewayStreamOpenInput): Promise<GatewayStreamSubscription> => {
      const ready = connection.state;
      const connectionId = ready.connectionId ?? 'not-ready';
      let notified = false;
      let entry: ActiveStreamInvalidation;
      const notify = (error: GatewaySourceError): void => {
        if (notified) return;
        notified = true;
        activeInvalidationsRef.current.delete(entry);
        try {
          input.onInvalidated?.(error);
        } catch {
          // Consumer invalidation cannot break connection cleanup.
        }
      };
      entry = { connectionId, notify };
      activeInvalidationsRef.current.add(entry);
      try {
        return await connection.openGatewayStream({
          ...input,
          onInvalidated: notify,
        });
      } catch (error) {
        activeInvalidationsRef.current.delete(entry);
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
