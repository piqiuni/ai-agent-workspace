import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PropsWithChildren,
} from 'react';
import { Platform } from 'react-native';
import type { MobilePlatform } from '../../security/contracts';
import { GatewayConnectionController } from './connectionController';
import { initialConnectionState } from './connectionState';
import {
  PairingCoordinator,
  PairingFlowError,
  type PairingFlowErrorCode,
} from './pairingCoordinator';
import {
  createDefaultMobileConnectionRuntime,
  type MobileConnectionRuntime,
} from './runtime';
import {
  publicPairingView,
  type ApprovedGatewayRecord,
  type ConnectionState,
  type PairingSession,
  type PairingSessionView,
} from './types';

export type PairingUiStatus = 'idle' | 'submitting' | 'pending' | 'approved' | 'error';

export interface GatewayConnectionContextValue {
  readonly gatewayHttpPort: number;
  readonly state: ConnectionState;
  readonly records: readonly ApprovedGatewayRecord[];
  readonly selectedRecord: ApprovedGatewayRecord | null;
  readonly pairingStatus: PairingUiStatus;
  readonly pairingView: PairingSessionView | null;
  readonly pairingError: PairingFlowErrorCode | null;
  readonly busy: boolean;
  beginPairing(rawPayload: string): Promise<boolean>;
  probePairing(): Promise<void>;
  clearPairing(): void;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  selectRecord(recordId: string): Promise<void>;
  removeSelected(): Promise<void>;
}

const GatewayConnectionContext = createContext<GatewayConnectionContextValue | null>(null);

function platformForRuntime(): MobilePlatform {
  return Platform.OS === 'ios' ? 'ios' : 'android';
}

export function GatewayConnectionProvider({
  children,
  runtime,
  gatewayHttpPort,
}: PropsWithChildren<{
  readonly runtime?: MobileConnectionRuntime;
  readonly gatewayHttpPort?: number;
}>) {
  const runtimeRef = useRef<MobileConnectionRuntime>(
    runtime ?? createDefaultMobileConnectionRuntime(),
  );
  const platform = platformForRuntime();
  const resolvedGatewayHttpPort = gatewayHttpPort ?? 8060;
  const coordinator = useMemo(
    () =>
      new PairingCoordinator({
        security: runtimeRef.current.security,
        store: runtimeRef.current.store,
        platform,
        gatewayHttpPort: resolvedGatewayHttpPort,
      }),
    [platform, resolvedGatewayHttpPort],
  );
  const [records, setRecords] = useState<readonly ApprovedGatewayRecord[]>([]);
  const [selectedRecordId, setSelectedRecordId] = useState<string | null>(null);
  const [pairingSession, setPairingSession] = useState<PairingSession | null>(null);
  const [pairingStatus, setPairingStatus] = useState<PairingUiStatus>('idle');
  const [pairingError, setPairingError] = useState<PairingFlowErrorCode | null>(null);
  const [busy, setBusy] = useState(false);
  const [controller, setController] = useState<GatewayConnectionController | null>(null);
  const [state, setState] = useState<ConnectionState>(initialConnectionState);

  const selectedRecord =
    records.find((record) => record.recordId === selectedRecordId) ?? records[0] ?? null;

  useEffect(() => {
    let active = true;
    void runtimeRef.current.store.list().then((stored) => {
      if (!active) return;
      setRecords(stored);
      setSelectedRecordId((current) => current ?? stored[0]?.recordId ?? null);
    });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!selectedRecord) {
      setController(null);
      setState(initialConnectionState);
      return;
    }
    const next = new GatewayConnectionController(selectedRecord, {
      security: runtimeRef.current.security,
      relay: runtimeRef.current.relay,
      e2ee: runtimeRef.current.e2ee,
      protocol: runtimeRef.current.protocol,
      store: runtimeRef.current.store,
      platform,
    });
    setController(next);
    setState(next.getState());
    const unsubscribe = next.subscribe(setState);
    return () => {
      unsubscribe();
      void next.dispose();
    };
  }, [platform, selectedRecord]);

  const beginPairing = useCallback(
    async (rawPayload: string): Promise<boolean> => {
      if (busy) return false;
      setBusy(true);
      setPairingError(null);
      setPairingStatus('submitting');
      try {
        const session = await coordinator.start(rawPayload);
        setPairingSession(session);
        setPairingStatus('pending');
        return true;
      } catch (error) {
        const code = error instanceof PairingFlowError ? error.code : 'unknown';
        setPairingError(code);
        setPairingStatus('error');
        setPairingSession(null);
        return false;
      } finally {
        setBusy(false);
      }
    },
    [busy, coordinator],
  );

  const probePairing = useCallback(async (): Promise<void> => {
    if (!pairingSession || busy) return;
    setBusy(true);
    setPairingError(null);
    try {
      const result = await coordinator.probe(pairingSession);
      if (result.status === 'pending') {
        setPairingStatus('pending');
        return;
      }
      setRecords((current) => [
        ...current.filter((record) => record.recordId !== result.record.recordId),
        result.record,
      ]);
      setSelectedRecordId(result.record.recordId);
      setPairingSession(null);
      setPairingStatus('approved');
    } catch (error) {
      const code = error instanceof PairingFlowError ? error.code : 'unknown';
      setPairingError(code);
      setPairingStatus('error');
      if (code === 'pairing_denied' || code === 'pairing_expired' || code === 'pairing_revoked') {
        setPairingSession(null);
      }
    } finally {
      setBusy(false);
    }
  }, [busy, coordinator, pairingSession]);

  const clearPairing = useCallback(() => {
    setPairingSession(null);
    setPairingError(null);
    setPairingStatus('idle');
  }, []);

  const connect = useCallback(async (): Promise<void> => {
    if (controller) await controller.connect();
  }, [controller]);

  const disconnect = useCallback(async (): Promise<void> => {
    if (controller) await controller.disconnect();
  }, [controller]);

  const selectRecord = useCallback(async (recordId: string): Promise<void> => {
    setSelectedRecordId(recordId);
  }, []);

  const removeSelected = useCallback(async (): Promise<void> => {
    if (!selectedRecord) return;
    if (controller) await controller.disconnect();
    await runtimeRef.current.store.remove(selectedRecord.recordId);
    const remaining = records.filter((record) => record.recordId !== selectedRecord.recordId);
    setRecords(remaining);
    setSelectedRecordId(remaining[0]?.recordId ?? null);
  }, [controller, records, selectedRecord]);

  const pairingView = useMemo(
    () => (pairingSession ? publicPairingView(pairingSession) : null),
    [pairingSession],
  );

  const value = useMemo<GatewayConnectionContextValue>(
    () => ({
      gatewayHttpPort: resolvedGatewayHttpPort,
      state,
      records,
      selectedRecord,
      pairingStatus,
      pairingView,
      pairingError,
      busy,
      beginPairing,
      probePairing,
      clearPairing,
      connect,
      disconnect,
      selectRecord,
      removeSelected,
    }),
    [
      state,
      resolvedGatewayHttpPort,
      records,
      selectedRecord,
      pairingStatus,
      pairingView,
      pairingError,
      busy,
      beginPairing,
      probePairing,
      clearPairing,
      connect,
      disconnect,
      selectRecord,
      removeSelected,
    ],
  );

  return (
    <GatewayConnectionContext.Provider value={value}>
      {children}
    </GatewayConnectionContext.Provider>
  );
}

export function useGatewayConnection(): GatewayConnectionContextValue {
  const value = useContext(GatewayConnectionContext);
  if (!value) {
    throw new Error('useGatewayConnection must be used inside GatewayConnectionProvider');
  }
  return value;
}
