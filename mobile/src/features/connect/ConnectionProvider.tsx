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
import { AppState, Platform } from 'react-native';
import type { MobilePlatform } from '../../security/contracts';
import { disabledP2pHandoffCoordinator } from '../../transport/routes/p2pHandoffContract';
import { P2pPathController } from '../../transport/routes/p2pPathController';
import {
  INITIAL_P2P_PATH_STATUS,
  type P2pPathStatusSnapshot,
} from '../../transport/routes/p2pPathTypes';
import { GatewayConnectionController } from './connectionController';
import {
  cleanupFailedSshRotation,
  forgetApprovedGatewaySelection,
} from './connectionRemoval';
import { initialConnectionState } from './connectionState';
import {
  readAutomaticConnectionRecoveryBlock,
  recoverConnectionOnRoute,
  type ConnectionRecoveryStatus,
} from './connectionRecovery';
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
  type AutomaticConnectionBlock,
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
  readonly recoveryStatus: ConnectionRecoveryStatus;
  readonly p2pPathStatus: P2pPathStatusSnapshot;
  beginPairing(rawPayload: string): Promise<boolean>;
  probePairing(): Promise<void>;
  clearPairing(): void;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  recoverOnRoute(routeKey: string): Promise<boolean>;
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
  const [p2pPathStatus, setP2pPathStatus] =
    useState<P2pPathStatusSnapshot>(INITIAL_P2P_PATH_STATUS);
  const [recoveryStatus, setRecoveryStatus] = useState<ConnectionRecoveryStatus>('idle');
  const recoveryFenceRef = useRef<AutomaticConnectionBlock | null>(null);
  const recoveryInFlightRef = useRef(false);
  const recoveryRefreshRef = useRef(0);
  const recoveryRefreshPromiseRef = useRef<Promise<AutomaticConnectionBlock | null> | null>(null);
  const recoveryAttemptRef = useRef(0);
  const p2pRouteGenerationRef = useRef(0);
  const p2pLastEpochRef = useRef<string | null>(null);
  const activeControllerRef = useRef<GatewayConnectionController | null>(null);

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
    recoveryFenceRef.current = null;
    recoveryInFlightRef.current = false;
    recoveryRefreshRef.current += 1;
    recoveryRefreshPromiseRef.current = null;
    recoveryAttemptRef.current += 1;
    activeControllerRef.current = null;
    setRecoveryStatus('idle');
    if (!selectedRecord) {
      setController(null);
      setState(initialConnectionState);
      setP2pPathStatus(INITIAL_P2P_PATH_STATUS);
      return;
    }
    let active = true;
    let next!: GatewayConnectionController;
    const p2pController = new P2pPathController({
      // #468 keeps production handoff disabled until #469 lands safe four-step switching.
      handoffCoordinator: disabledP2pHandoffCoordinator,
      policy: null,
      onStateChange: (snapshot) => {
        if (active) setP2pPathStatus(snapshot);
      },
    });
    if (AppState.currentState === 'background' || AppState.currentState === 'inactive') {
      p2pController.onAppBackgrounded();
    }
    const appStateSubscription = AppState.addEventListener('change', (nextAppState) => {
      if (nextAppState === 'active') p2pController.onAppForegrounded();
      else p2pController.onAppBackgrounded();
    });
    let authRejected = false;
    let genuinelyRevoked = false;
    p2pLastEpochRef.current = null;
    setP2pPathStatus(p2pController.getSnapshot());
    const refreshRecoveryFence = async (): Promise<AutomaticConnectionBlock | null> => {
      const refreshId = ++recoveryRefreshRef.current;
      const live = next.getState();
      if (live.lastConnectedAt !== undefined && live.userScope !== undefined) {
        recoveryFenceRef.current = 'recovery_unavailable';
        setRecoveryStatus('checking');
      }
      const block = await readAutomaticConnectionRecoveryBlock({
        record: selectedRecord,
        state: live,
        ...(runtimeRef.current.recoveryStorage
          ? { storage: runtimeRef.current.recoveryStorage }
          : {}),
      });
      if (!active || refreshId !== recoveryRefreshRef.current) {
        return recoveryFenceRef.current ?? block;
      }
      recoveryFenceRef.current = block;
      setRecoveryStatus(
        block === 'write_outcome_unknown'
          ? 'required'
          : block === 'recovery_unavailable'
            ? 'unavailable'
            : 'idle',
      );
      return block;
    };
    const automaticConnectionBlock = async (): Promise<AutomaticConnectionBlock | null> => {
      const pending = recoveryRefreshPromiseRef.current;
      if (pending) {
        try {
          await pending;
        } catch {
          // A failed fence read still falls through to a fresh fail-closed read.
        }
      }
      if (!active || recoveryInFlightRef.current) return 'recovery_unavailable';
      return refreshRecoveryFence();
    };
    next = new GatewayConnectionController(selectedRecord, {
      security: runtimeRef.current.security,
      relay: runtimeRef.current.relay,
      sshRoute: runtimeRef.current.sshRoute,
      e2ee: runtimeRef.current.e2ee,
      protocol: runtimeRef.current.protocol,
      store: runtimeRef.current.store,
      platform,
      automaticConnectionBlock,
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
    const startRecoveryRefresh = (): void => {
      const task = refreshRecoveryFence();
      recoveryRefreshPromiseRef.current = task;
      void task.finally(() => {
        if (recoveryRefreshPromiseRef.current === task) recoveryRefreshPromiseRef.current = null;
      });
    };
    activeControllerRef.current = next;
    setController(next);
    setState(next.getState());
    const unsubscribe = next.subscribe((nextState) => {
      setState(nextState);
      if (nextState.phase === 'ready') {
        startRecoveryRefresh();
        const epoch = nextState.connectionEpoch ?? null;
        if (epoch !== p2pLastEpochRef.current) {
          p2pLastEpochRef.current = epoch;
          p2pRouteGenerationRef.current += 1;
        }
        const relayContext = {
          routeKind: nextState.route?.kind === 'ssh' ? ('ssh' as const) : ('relay' as const),
          strictRoutePreference:
            nextState.route?.kind === 'ssh' ? ('ssh-only' as const) : ('auto' as const),
          gatewayId: selectedRecord.gateway.id,
          deviceId: selectedRecord.deviceId,
          gatewayKeyEpoch: selectedRecord.gateway.publicBundle.keyEpoch,
          deviceKeyEpoch: selectedRecord.deviceKeyEpoch,
          grantRevision: nextState.grantRevision ?? selectedRecord.grantRevision,
          routeGeneration: Math.max(1, p2pRouteGenerationRef.current),
          capabilitySetDigest:
            nextState.capabilitySetDigest ?? selectedRecord.capabilitySetDigest,
          protocolVersion: nextState.protocolVersion,
          platform,
          relayHealthy: true,
          connectionEpoch: epoch,
        };
        if (authRejected && !genuinelyRevoked) {
          authRejected = false;
          p2pController.onRelayReauthenticated(relayContext);
        } else {
          p2pController.onRelayReady(relayContext);
        }
      } else if (
        nextState.phase === 'revoked' ||
        nextState.phase === 'auth-rejected' ||
        nextState.phase === 'incompatible' ||
        nextState.phase === 'no-gateway'
      ) {
        if (nextState.phase === 'revoked') {
          genuinelyRevoked = true;
          authRejected = false;
          p2pController.updateAuthority({ revoked: true });
        } else if (nextState.phase === 'auth-rejected') {
          if (!genuinelyRevoked) authRejected = true;
          p2pController.updateAuthority({ revoked: true });
        } else {
          p2pController.onRelayLost();
        }
        recoveryRefreshRef.current += 1;
        recoveryRefreshPromiseRef.current = null;
        recoveryFenceRef.current = null;
        setRecoveryStatus('idle');
      } else if (
        nextState.phase === 'offline' ||
        nextState.phase === 'reconnecting' ||
        nextState.phase === 'suspended' ||
        nextState.phase === 'unpaired'
      ) {
        p2pController.onRelayLost();
      }
    });
    return () => {
      active = false;
      appStateSubscription.remove();
      void p2pController.dispose();
      recoveryRefreshRef.current += 1;
      recoveryRefreshPromiseRef.current = null;
      if (activeControllerRef.current === next) activeControllerRef.current = null;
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
    if (pairingSession) void coordinator.cancel(pairingSession).catch(() => {});
    setPairingSession(null);
    setPairingFailureView(null);
    setPairingError(null);
    setPairingStatus('idle');
  }, [coordinator, pairingSession]);

  const connect = useCallback(async (): Promise<void> => {
    if (controller) await controller.connect();
  }, [controller]);

  const disconnect = useCallback(async (): Promise<void> => {
    if (controller) await controller.disconnect();
  }, [controller]);

  const recoverOnRoute = useCallback(
    async (routeKey: string): Promise<boolean> => {
      if (!controller || !selectedRecord || recoveryInFlightRef.current) return false;
      const targetController = controller;
      const targetRecord = selectedRecord;
      const attempt = ++recoveryAttemptRef.current;
      recoveryInFlightRef.current = true;
      recoveryFenceRef.current = 'recovery_unavailable';
      setRecoveryStatus('recovering');
      try {
        const result = await recoverConnectionOnRoute({
          record: targetRecord,
          state: targetController.getState(),
          routeKey,
          controller: targetController,
          ...(runtimeRef.current.recoveryStorage
            ? { storage: runtimeRef.current.recoveryStorage }
            : {}),
        });
        if (
          activeControllerRef.current !== targetController ||
          attempt !== recoveryAttemptRef.current
        ) {
          return false;
        }
        if (!result.ok) {
          if (result.reason === 'unscoped' || result.reason === 'journal_unavailable') {
            setRecoveryStatus('unavailable');
          } else {
            setRecoveryStatus('failed');
          }
          return false;
        }
        recoveryFenceRef.current = result.block;
        setRecoveryStatus(
          result.block === 'write_outcome_unknown'
            ? 'required'
            : result.block === 'recovery_unavailable'
              ? 'unavailable'
              : 'idle',
        );
        return true;
      } catch {
        setRecoveryStatus('failed');
        return false;
      } finally {
        if (attempt === recoveryAttemptRef.current) recoveryInFlightRef.current = false;
      }
    },
    [controller, selectedRecord],
  );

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
      await forgetApprovedGatewaySelection({
        record: selectedRecord,
        sshCredentials: runtimeRef.current.sshCredentials,
        authorizedKeyUploader,
        revokeLocal: async () => {
          await runtimeRef.current.sshCredentials?.revokeGateway({
            gatewayId: selectedRecord.gateway.id,
            deviceId: selectedRecord.deviceId,
          });
        },
        removeMetadata: () => runtimeRef.current.store.remove(selectedRecord.recordId),
      });
      setMetadataStorageState('ready');
    } catch {
      setMetadataStorageState('unavailable');
      return;
    }
    const remaining = records.filter((record) => record.recordId !== selectedRecord.recordId);
    setRecords(remaining);
    setSelectedRecordId(remaining[0]?.recordId ?? null);
  }, [authorizedKeyUploader, controller, records, selectedRecord]);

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
    try {
      await authorizedKeyUploader(nextRequest);
    } catch (error) {
      await cleanupFailedSshRotation({
        authorizedKeyUploader,
        stagedRequest: nextRequest,
      });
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
      recoveryStatus,
      p2pPathStatus,
      beginPairing,
      probePairing,
      clearPairing,
      connect,
      disconnect,
      recoverOnRoute,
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
      recoveryStatus,
      p2pPathStatus,
      beginPairing,
      probePairing,
      clearPairing,
      connect,
      disconnect,
      recoverOnRoute,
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
