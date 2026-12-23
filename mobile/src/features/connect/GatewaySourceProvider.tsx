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
import {
  openGatewaySourceStream,
  type ActiveGatewayStreamInvalidation,
} from './gatewayStreamBoundary';

const GatewaySourceContext = createContext<GatewaySource | null>(null);

export function GatewaySourceProvider({ children }: PropsWithChildren) {
  const connection = useGatewayConnection();
  const {
    demoPreviewAvailable,
    demoPreviewEnabled,
    setDemoPreviewEnabled,
  } = useAppShell();
  const invalidationRef = useRef(new GatewaySourceInvalidationHub());
  const activeInvalidationsRef = useRef(new Set<ActiveGatewayStreamInvalidation>());
  const previousReadyRef = useRef<GatewaySourceConnection | null>(null);
  const retainedCacheScopeRef = useRef<GatewaySourceTrustedCacheScope | null>(null);

  useEffect(() => {
    if (
      demoPreviewEnabled &&
      (!demoPreviewAvailable ||
        (connection.records.length > 0 ||
          connection.selectedRecord !== null ||
          connection.pairingStatus !== 'idle'))
    ) {
      setDemoPreviewEnabled(false);
    }
  }, [
    demoPreviewAvailable,
    connection.pairingStatus,
    connection.records.length,
    connection.selectedRecord,
    demoPreviewEnabled,
    setDemoPreviewEnabled,
  ]);

  const openStream = useCallback(
    (input: GatewayStreamOpenInput): Promise<GatewayStreamSubscription> =>
      openGatewaySourceStream(
        connection,
        activeInvalidationsRef.current,
        input,
      ),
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
          demoSelected: demoPreviewAvailable && demoPreviewEnabled,
          retainedCacheScope: retainedCacheScopeRef.current,
        },
        {
          invalidation: invalidationRef.current,
          request: connection.requestGateway,
          sendBinary: connection.sendGatewayBinary,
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
      connection.sendGatewayBinary,
      connection.selectedRecord,
      connection.state,
      demoPreviewAvailable,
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
