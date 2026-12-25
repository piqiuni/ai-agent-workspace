import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { GatewaySource, GatewaySourceCapability } from '../connect';
import {
  classifyProductionEntryCondition,
  type ProductionEntryCondition,
} from '../connect/productionEntryMatrix';
import { MobileDiagnosticsController } from './diagnosticsController';
import {
  createRealDiagnosticsGatewayClient,
  createUnavailableDiagnosticsGatewayClient,
  resolveMobileDiagnosticsCapability,
} from './realGatewayClient';
import {
  INITIAL_MOBILE_DIAGNOSTICS_STATE,
  type MobileDiagnosticsGatewayClient,
  type MobileDiagnosticsState,
} from './types';

export type DiagnosticsGatewayResolution =
  | {
      readonly kind: 'client';
      readonly client: MobileDiagnosticsGatewayClient;
      readonly capabilities: readonly GatewaySourceCapability[];
      readonly fixtureControls: false;
    }
  | {
      readonly kind: 'unavailable';
      readonly condition: ProductionEntryCondition;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function resolveDiagnosticsGatewayEntry(
  source: unknown,
  enabled: boolean,
): DiagnosticsGatewayResolution {
  if (!enabled) return { kind: 'unavailable', condition: 'loading' };
  if (!isRecord(source)) return { kind: 'unavailable', condition: 'error' };
  if (source.mode === 'demo') return { kind: 'unavailable', condition: 'demo-disabled' };
  if (source.mode === 'real-not-ready') {
    return {
      kind: 'unavailable',
      condition: classifyProductionEntryCondition(source, false),
    };
  }
  if (source.mode !== 'real-ready' || typeof source.request !== 'function') {
    return { kind: 'unavailable', condition: 'error' };
  }
  const capability = resolveMobileDiagnosticsCapability(source.capabilities);
  if (!capability.ok) {
    if (capability.reason === 'permission-denied') {
      return {
        kind: 'client',
        client: createUnavailableDiagnosticsGatewayClient('permission-denied'),
        capabilities: [],
        fixtureControls: false,
      };
    }
    if (capability.reason === 'unsupported') {
      return {
        kind: 'client',
        client: createUnavailableDiagnosticsGatewayClient('unsupported'),
        capabilities: [],
        fixtureControls: false,
      };
    }
    return { kind: 'unavailable', condition: capability.reason };
  }
  return {
    kind: 'client',
    client: createRealDiagnosticsGatewayClient(source),
    capabilities: capability.capabilities,
    fixtureControls: false,
  };
}

export class GatewayDiagnosticsSession {
  private readonly controller: MobileDiagnosticsController;

  constructor(client: MobileDiagnosticsGatewayClient) {
    this.controller = new MobileDiagnosticsController(client);
  }

  getState(): MobileDiagnosticsState {
    return this.controller.getState();
  }

  subscribe(listener: (state: MobileDiagnosticsState) => void): () => void {
    return this.controller.subscribe(listener);
  }

  start(): Promise<void> {
    return this.controller.load();
  }

  refresh(): Promise<void> {
    return this.controller.refresh();
  }

  async dispose(): Promise<void> {
    await this.controller.dispose();
  }
}

export type GatewayDiagnosticsEntry =
  | {
      readonly kind: 'view';
      readonly state: MobileDiagnosticsState;
      refresh: () => Promise<void>;
    }
  | {
      readonly kind: 'unavailable';
      readonly condition: ProductionEntryCondition;
    };

export function useGatewayDiagnostics(
  source: GatewaySource,
  enabled: boolean,
): GatewayDiagnosticsEntry {
  const resolution = useMemo(
    () => resolveDiagnosticsGatewayEntry(source, enabled),
    [enabled, source],
  );
  const client = resolution.kind === 'client' ? resolution.client : null;
  const [state, setState] = useState<MobileDiagnosticsState>(
    INITIAL_MOBILE_DIAGNOSTICS_STATE,
  );
  const sessionRef = useRef<GatewayDiagnosticsSession | null>(null);

  useEffect(() => {
    if (!client) {
      sessionRef.current = null;
      setState(INITIAL_MOBILE_DIAGNOSTICS_STATE);
      return undefined;
    }
    const session = new GatewayDiagnosticsSession(client);
    sessionRef.current = session;
    setState(session.getState());
    const unsubscribe = session.subscribe(setState);
    void session.start();
    return () => {
      unsubscribe();
      if (sessionRef.current === session) sessionRef.current = null;
      void session.dispose();
    };
  }, [client]);

  const refresh = useCallback(
    () => sessionRef.current?.refresh() ?? Promise.resolve(),
    [],
  );

  if (resolution.kind === 'unavailable') {
    return { kind: 'unavailable', condition: resolution.condition };
  }
  return { kind: 'view', state, refresh };
}
