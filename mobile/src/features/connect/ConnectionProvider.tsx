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
import { createPairingEnrollmentTransport } from './pairingEnrollmentTransport';
import {
  GatewaySourceError,
  type GatewayStreamOpenInput,
  type GatewayStreamSubscription,
} from './gatewaySource';
import {
  createDefaultMobileConnectionRuntime,
  type MobileNativeRuntimeState,
  type MobileConnectionRuntime,
} from './runtime';
import { createGatewaySshAuthorizedKeyUploader } from '../../transport/ssh/authorizedKeyProvisioning';
import {
  formatSshAuthorizedKeysLine,
  type SshAuthorizedKeyUploader,
} from '../../transport/ssh/routeCredentials';
import {
  publicPairingView,
  type ApprovedGatewayRecord,
  type ConnectionState,
  type PairingSession,
  type PairingSessionView,
  type PairingUiStatus,
} from './types';

export interface GatewayConnectionContextValue {
  readonly gatewayHttpPort: number | undefined;
  readonly state: ConnectionState;
  readonly records: readonly ApprovedGatewayRecord[];
  readonly selectedRecord: ApprovedGatewayRecord | null;
  readonly pairingStatus: PairingUiStatus;
  readonly pairingView: PairingSessionView | null;
  readonly pairingError: PairingFlowErrorCode | null;
  readonly nativeRuntimeState: MobileNativeRuntimeState;
  readonly metadataStorageState: 'ready' | 'unavailable';
  readonly recordsLoaded: boolean;
  readonly pairingFailureView: PairingSessionView | null;
  readonly busy: boolean;
  beginPairing(rawPayload: string): Promise<boolean>;
  probePairing(): Promise<void>;
  clearPairing(): void;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  retryMetadataStorage(): Promise<void>;
  selectRecord(recordId: string): Promise<void>;
  removeSelected(): Promise<void>;
  rotateSelectedSshRouteKey(): Promise<void>;
  requestGateway(
    method: string,
    params: Readonly<Record<string, unknown>>,
    options?: { readonly operationId?: string },
  ): Promise<unknown>;
  sendGatewayBinary(payload: Uint8Array): Promise<void>;
  openGatewayStream(input: GatewayStreamOpenInput): Promise<GatewayStreamSubscription>;
}

const GatewayConnectionContext = createContext<GatewayConnectionContextValue | null>(null);

function platformForRuntime(): MobilePlatform {
  return Platform.OS === 'ios' ? 'ios' : 'android';
}

export function GatewayConnectionProvider({
  children,
  runtime,
  gatewayHttpPort,
  gatewayHttpOrigin,
  sshAuthorizedKeyUploader,
}: PropsWithChildren<{
  readonly runtime?: MobileConnectionRuntime;
  readonly gatewayHttpPort: number | undefined;
  readonly gatewayHttpOrigin?: string;
  readonly sshAuthorizedKeyUploader?: SshAuthorizedKeyUploader;
}>) {
  const runtimeRef = useRef<MobileConnectionRuntime>(
    runtime ?? createDefaultMobileConnectionRuntime(),
  );
  const platform = platformForRuntime();
  const authorizedKeyUploader = useMemo(
    () =>
      sshAuthorizedKeyUploader ??
      createGatewaySshAuthorizedKeyUploader({
        gatewayHttpOrigin,
        gatewayHttpPort,
        signDeviceMutation: runtimeRef.current.sshCredentials?.signAuthorizedKeyMutation?.bind(
          runtimeRef.current.sshCredentials,
        ),
      }),
    [gatewayHttpOrigin, gatewayHttpPort, sshAuthorizedKeyUploader],
  );
  const coordinator = useMemo(
    () =>
      new PairingCoordinator({
        security: runtimeRef.current.security,
        store: runtimeRef.current.store,
        platform,
        gatewayHttpPort,
        sshCredentials: runtimeRef.current.sshCredentials,
        uploadSshAuthorizedKey: authorizedKeyUploader,
        enrollmentTransport: createPairingEnrollmentTransport({
          relay: runtimeRef.current.relay,
          ssh: runtimeRef.current.ssh,
          e2ee: runtimeRef.current.e2ee,
          protocol: runtimeRef.current.protocol,
          platform,
        }),
      }),
    [authorizedKeyUploader, gatewayHttpPort, platform],
  );
  const [records, setRecords] = useState<readonly ApprovedGatewayRecord[]>([]);
  const [selectedRecordId, setSelectedRecordId] = useState<string | null>(null);
  const [pairingSession, setPairingSession] = useState<PairingSession | null>(null);
  const [pairingStatus, setPairingStatus] = useState<PairingUiStatus>('idle');
  const [pairingError, setPairingError] = useState<PairingFlowErrorCode | null>(null);
  const [metadataStorageState, setMetadataStorageState] = useState<'ready' | 'unavailable'>(
    'ready',
  );
  const [recordsLoaded, setRecordsLoaded] = useState(false);
  const [pairingFailureView, setPairingFailureView] = useState<PairingSessionView | null>(null);
  const [busy, setBusy] = useState(false);
  const [controller, setController] = useState<GatewayConnectionController | null>(null);
  const [state, setState] = useState<ConnectionState>(initialConnectionState);

  const selectedRecord =
    records.find((record) => record.recordId === selectedRecordId) ?? records[0] ?? null;

  const loadStoredRecords = useCallback(async (): Promise<void> => {
    try {
      const stored = await runtimeRef.current.store.list();
      setMetadataStorageState('ready');
      setRecords(stored);
      setSelectedRecordId((current) => current ?? stored[0]?.recordId ?? null);
    } catch {
      setMetadataStorageState('unavailable');
    } finally {
      setRecordsLoaded(true);
    }
  }, []);

  useEffect(() => {
    let active = true;
    void runtimeRef.current.store
      .list()
      .then((stored) => {
        if (!active) return;
        setMetadataStorageState('ready');
        setRecords(stored);
        setSelectedRecordId((current) => current ?? stored[0]?.recordId ?? null);
        setRecordsLoaded(true);
      })
      .catch(() => {
        if (active) {
          setMetadataStorageState('unavailable');
          setRecordsLoaded(true);
        }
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
      sshRoute: runtimeRef.current.sshRoute,
      e2ee: runtimeRef.current.e2ee,
      protocol: runtimeRef.current.protocol,
      store: runtimeRef.current.store,
      platform,
      onMetadataError: () => setMetadataStorageState('unavailable'),
      onAuthorizationRevoked: runtimeRef.current.sshCredentials
        ? async () => {
            await runtimeRef.current.sshCredentials!.revokeGateway({
              gatewayId: selectedRecord.gateway.id,
              deviceId: selectedRecord.deviceId,
            });
          }
        : undefined,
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
      setPairingFailureView(null);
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
      setMetadataStorageState('ready');
      setSelectedRecordId(result.record.recordId);
      setPairingSession(null);
      setPairingFailureView(null);
      setPairingStatus('approved');
    } catch (error) {
      const code = error instanceof PairingFlowError ? error.code : 'unknown';
      if (pairingSession) {
        setPairingFailureView(publicPairingView(pairingSession));
      }
      setPairingError(code);
      setPairingStatus('error');
      if (!(error instanceof PairingFlowError)) setMetadataStorageState('unavailable');
      if (code === 'pairing_denied' || code === 'pairing_expired' || code === 'pairing_revoked') {
        setPairingSession(null);
      }
    } finally {
      setBusy(false);
    }
  }, [busy, coordinator, pairingSession]);

  const clearPairing = useCallback(() => {
    setPairingSession(null);
    setPairingFailureView(null);
    setPairingError(null);
    setPairingStatus('idle');
  }, []);

  const connect = useCallback(async (): Promise<void> => {
    if (controller) await controller.connect();
  }, [controller]);

  const disconnect = useCallback(async (): Promise<void> => {
    if (controller) await controller.disconnect();
  }, [controller]);

  const retryMetadataStorage = useCallback(async (): Promise<void> => {
    try {
      await runtimeRef.current.store.retry();
      await loadStoredRecords();
    } catch {
      setMetadataStorageState('unavailable');
    }
  }, [loadStoredRecords]);

  const selectRecord = useCallback(async (recordId: string): Promise<void> => {
    setSelectedRecordId(recordId);
  }, []);

  const removeSelected = useCallback(async (): Promise<void> => {
    if (!selectedRecord) return;
    if (controller) await controller.disconnect();
    try {
      await runtimeRef.current.sshCredentials?.revokeGateway({
        gatewayId: selectedRecord.gateway.id,
        deviceId: selectedRecord.deviceId,
      });
      await runtimeRef.current.store.remove(selectedRecord.recordId);
      setMetadataStorageState('ready');
    } catch {
      setMetadataStorageState('unavailable');
      return;
    }
    const remaining = records.filter((record) => record.recordId !== selectedRecord.recordId);
    setRecords(remaining);
    setSelectedRecordId(remaining[0]?.recordId ?? null);
  }, [controller, records, selectedRecord]);

  const rotateSelectedSshRouteKey = useCallback(async (): Promise<void> => {
    if (!selectedRecord || !controller) return;
    const route = selectedRecord.routes.find(
      (candidate) => candidate.kind === 'ssh',
    );
    const credentials = runtimeRef.current.sshCredentials;
    if (!route || route.kind !== 'ssh' || !credentials) {
      return;
    }
    await controller.disconnect();
    const current = await credentials.authorize({
      gatewayId: selectedRecord.gateway.id,
      deviceId: selectedRecord.deviceId,
      route,
      grantRevision: selectedRecord.grantRevision,
    });
    const rotated = await credentials.rotate({
      deviceId: selectedRecord.deviceId,
      routeHandle: current.routeHandle,
    });
    const nextRequest = {
      gatewayId: selectedRecord.gateway.id,
      deviceId: selectedRecord.deviceId,
      bootstrapDigest: selectedRecord.bootstrapDigest,
      route: rotated.route,
      routeHandle: rotated.routeHandle,
      keyHandle: rotated.keyHandle,
      publicKey: rotated.publicKey,
      keyFingerprint: rotated.fingerprint,
      authorizedKeysLine: formatSshAuthorizedKeysLine(
        rotated.route,
        rotated.publicKey,
      ),
    } as const;
    const remove = authorizedKeyUploader.remove?.bind(authorizedKeyUploader);
    const currentRemoval = {
      gatewayId: selectedRecord.gateway.id,
      deviceId: selectedRecord.deviceId,
      bootstrapDigest: selectedRecord.bootstrapDigest,
      route,
      routeHandle: current.routeHandle,
      keyHandle: current.keyHandle,
      publicKey: current.publicKey,
      keyFingerprint: current.fingerprint,
    } as const;
    try {
      await authorizedKeyUploader(nextRequest);
    } catch (error) {
      try {
        await remove?.(currentRemoval);
      } catch {
        // Gateway cleanup remains durable even when this attempt fails.
      }
      try {
        await remove?.({
        gatewayId: nextRequest.gatewayId,
        deviceId: nextRequest.deviceId,
        bootstrapDigest: nextRequest.bootstrapDigest,
        route: nextRequest.route,
        routeHandle: nextRequest.routeHandle,
        keyHandle: nextRequest.keyHandle,
        publicKey: nextRequest.publicKey,
        keyFingerprint: nextRequest.keyFingerprint,
        });
      } catch {
        // Keep the original provisioning failure.
      }
      throw error;
    }
  }, [authorizedKeyUploader, controller, selectedRecord]);

  const requestGateway = useCallback(
    async (
      method: string,
      params: Readonly<Record<string, unknown>>,
      options?: { readonly operationId?: string },
    ): Promise<unknown> => {
      if (!controller) {
        throw new GatewaySourceError({ code: 'not-ready', safeToRetrySameOperation: false });
      }
      return controller.request(method, params, options);
    },
    [controller],
  );

  const openGatewayStream = useCallback(
    async (input: GatewayStreamOpenInput): Promise<GatewayStreamSubscription> => {
      if (!controller) {
        throw new GatewaySourceError({ code: 'not-ready', safeToRetrySameOperation: false });
      }
      return controller.openStream(input);
    },
    [controller],
  );

  const sendGatewayBinary = useCallback(
    async (payload: Uint8Array): Promise<void> => {
      if (!controller) {
        throw new GatewaySourceError({ code: 'not-ready', safeToRetrySameOperation: false });
      }
      return controller.sendBinary(payload);
    },
    [controller],
  );

  const pairingView = useMemo(
    () => (pairingSession ? publicPairingView(pairingSession) : null),
    [pairingSession],
  );

  const value = useMemo<GatewayConnectionContextValue>(
    () => ({
      gatewayHttpPort,
      state,
      records,
      selectedRecord,
      pairingStatus,
      pairingView,
      pairingError,
      nativeRuntimeState: runtimeRef.current.nativeState,
      metadataStorageState,
      recordsLoaded,
      pairingFailureView,
      busy,
      beginPairing,
      probePairing,
      clearPairing,
      connect,
      disconnect,
      retryMetadataStorage,
      selectRecord,
      removeSelected,
      rotateSelectedSshRouteKey,
      requestGateway,
      sendGatewayBinary,
      openGatewayStream,
    }),
    [
      state,
      gatewayHttpPort,
      records,
      selectedRecord,
      pairingStatus,
      pairingView,
      pairingError,
      runtimeRef.current.nativeState,
      metadataStorageState,
      recordsLoaded,
      pairingFailureView,
      busy,
      beginPairing,
      probePairing,
      clearPairing,
      connect,
      disconnect,
      retryMetadataStorage,
      selectRecord,
      removeSelected,
      rotateSelectedSshRouteKey,
      requestGateway,
      sendGatewayBinary,
      openGatewayStream,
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
