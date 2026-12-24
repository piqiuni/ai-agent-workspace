import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { GatewaySource } from '../connect';
import {
  classifyProductionEntryCondition,
  type ProductionEntryCondition,
} from '../connect/productionEntryMatrix';
import {
  createOperationRecoveryJournal,
  operationRecoveryScopeFromGatewaySource,
} from '../recovery';
import {
  MobileComposeController,
  type ComposeSubmitOutcome,
} from './composeController';
import {
  createComposePendingJournal,
  type ComposePendingJournal,
} from './composePendingJournal';
import {
  createRealComposeGatewayClient,
  createUnavailableComposeGatewayClient,
  resolveMobileComposeCapability,
} from './realGatewayClient';
import {
  INITIAL_COMPOSE_STATE,
  type ComposeGatewayClient,
  type ComposeMode,
  type ComposeProviderId,
  type ComposeState,
} from './types';

export type ComposeGatewayResolution =
  | {
      readonly kind: 'client';
      readonly client: ComposeGatewayClient;
      readonly pendingJournal: ComposePendingJournal | null;
      readonly fixtureControls: false;
    }
  | {
      readonly kind: 'unavailable';
      readonly condition: ProductionEntryCondition;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function resolveComposeGatewayEntry(
  source: unknown,
  enabled: boolean,
  options: { readonly pendingJournal?: ComposePendingJournal | null } = {},
): ComposeGatewayResolution {
  if (!enabled) {
    return { kind: 'unavailable', condition: 'loading' };
  }
  if (!isRecord(source)) {
    return { kind: 'unavailable', condition: 'error' };
  }
  if (source.mode === 'demo') {
    return { kind: 'unavailable', condition: 'demo-disabled' };
  }
  if (source.mode === 'real-not-ready') {
    return {
      kind: 'unavailable',
      condition: classifyProductionEntryCondition(source, false),
    };
  }
  if (source.mode !== 'real-ready' || typeof source.request !== 'function') {
    return { kind: 'unavailable', condition: 'error' };
  }
  const capability = resolveMobileComposeCapability(source.capabilities);
  if (!capability.ok) {
    if (capability.reason === 'permission-denied') {
      return {
        kind: 'client',
        client: createUnavailableComposeGatewayClient('permission-denied'),
        pendingJournal: null,
        fixtureControls: false,
      };
    }
    if (capability.reason === 'unsupported') {
      return {
        kind: 'client',
        client: createUnavailableComposeGatewayClient('unsupported'),
        pendingJournal: null,
        fixtureControls: false,
      };
    }
    return { kind: 'unavailable', condition: capability.reason };
  }
  let pendingJournal: ComposePendingJournal | null =
    options.pendingJournal === undefined ? null : options.pendingJournal;
  if (options.pendingJournal === undefined) {
    const scope = operationRecoveryScopeFromGatewaySource(source as unknown as GatewaySource);
    if (scope) {
      pendingJournal = createComposePendingJournal(
        createOperationRecoveryJournal(scope),
      );
    }
  }
  return {
    kind: 'client',
    client: createRealComposeGatewayClient(source, capability.writeAccess),
    pendingJournal,
    fixtureControls: false,
  };
}

export type GatewayComposeEntry =
  | {
      readonly kind: 'view';
      readonly state: ComposeState;
      refresh: () => Promise<void>;
      selectMode: (mode: ComposeMode) => void;
      selectHost: (hostId: string) => void;
      selectWorkspace: (workspaceId: string) => void;
      selectProvider: (provider: ComposeProviderId) => void;
      selectAssistant: (assistantId: string) => void;
      setModelId: (value: string) => void;
      setPrompt: (value: string) => void;
      submit: () => Promise<ComposeSubmitOutcome>;
      checkOperationStatus: () => Promise<void>;
      dismissPending: () => Promise<void>;
    }
  | {
      readonly kind: 'unavailable';
      readonly condition: ProductionEntryCondition;
    };

export function useGatewayCompose(
  source: GatewaySource,
  enabled: boolean,
  options: {
    readonly onDraftClear?: () => void;
    readonly pendingJournal?: ComposePendingJournal | null;
  } = {},
): GatewayComposeEntry {
  const onDraftClearRef = useRef(options.onDraftClear);
  onDraftClearRef.current = options.onDraftClear;

  const resolution = useMemo(
    () =>
      resolveComposeGatewayEntry(source, enabled, {
        ...(options.pendingJournal === undefined
          ? {}
          : { pendingJournal: options.pendingJournal }),
      }),
    [enabled, options.pendingJournal, source],
  );
  const client = resolution.kind === 'client' ? resolution.client : null;
  const pendingJournal =
    resolution.kind === 'client' ? resolution.pendingJournal : null;
  const [state, setState] = useState<ComposeState>(INITIAL_COMPOSE_STATE);
  const controllerRef = useRef<MobileComposeController | null>(null);

  useEffect(() => {
    if (!client) {
      controllerRef.current = null;
      setState(INITIAL_COMPOSE_STATE);
      return undefined;
    }
    const controller = new MobileComposeController(client, {
      pendingJournal,
      onDraftClear: () => onDraftClearRef.current?.(),
    });
    controllerRef.current = controller;
    setState(controller.getState());
    const unsubscribe = controller.subscribe(setState);
    void controller.load();
    return () => {
      unsubscribe();
      if (controllerRef.current === controller) controllerRef.current = null;
      void controller.dispose();
    };
  }, [client, pendingJournal]);

  const refresh = useCallback(
    () => controllerRef.current?.refresh() ?? Promise.resolve(),
    [],
  );
  const selectMode = useCallback(
    (mode: ComposeMode) => controllerRef.current?.selectMode(mode),
    [],
  );
  const selectHost = useCallback(
    (hostId: string) => controllerRef.current?.selectHost(hostId),
    [],
  );
  const selectWorkspace = useCallback(
    (workspaceId: string) => controllerRef.current?.selectWorkspace(workspaceId),
    [],
  );
  const selectProvider = useCallback(
    (provider: ComposeProviderId) => controllerRef.current?.selectProvider(provider),
    [],
  );
  const selectAssistant = useCallback(
    (assistantId: string) => controllerRef.current?.selectAssistant(assistantId),
    [],
  );
  const setModelId = useCallback(
    (value: string) => controllerRef.current?.setModelId(value),
    [],
  );
  const setPrompt = useCallback(
    (value: string) => controllerRef.current?.setPrompt(value),
    [],
  );
  const submit = useCallback(
    () =>
      controllerRef.current?.submit() ??
      Promise.resolve<ComposeSubmitOutcome>({ kind: 'blocked' }),
    [],
  );
  const checkOperationStatus = useCallback(
    () => controllerRef.current?.checkOperationStatus() ?? Promise.resolve(),
    [],
  );
  const dismissPending = useCallback(
    () => controllerRef.current?.dismissPending() ?? Promise.resolve(),
    [],
  );

  if (resolution.kind === 'unavailable') {
    return { kind: 'unavailable', condition: resolution.condition };
  }
  return {
    kind: 'view',
    state,
    refresh,
    selectMode,
    selectHost,
    selectWorkspace,
    selectProvider,
    selectAssistant,
    setModelId,
    setPrompt,
    submit,
    checkOperationStatus,
    dismissPending,
  };
}
