import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { GatewaySource, GatewaySourceCapability } from '../connect';
import {
  classifyProductionEntryCondition,
  type ProductionEntryCondition,
} from '../connect/productionEntryMatrix';
import {
  createRealServicesGatewayClient,
  createUnavailableServicesGatewayClient,
  resolveMobileServicesCapability,
} from './realGatewayClient';
import { MobileServicesController } from './servicesController';
import {
  INITIAL_MOBILE_SERVICES_STATE,
  type MobileServicesGatewayClient,
  type MobileServicesState,
} from './types';

export type ServicesGatewayResolution =
  | {
      readonly kind: 'client';
      readonly client: MobileServicesGatewayClient;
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

export function resolveServicesGatewayEntry(
  source: unknown,
  enabled: boolean,
): ServicesGatewayResolution {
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
  const capability = resolveMobileServicesCapability(source.capabilities);
  if (!capability.ok) {
    if (capability.reason === 'permission-denied') {
      return {
        kind: 'client',
        client: createUnavailableServicesGatewayClient('permission-denied'),
        capabilities: [],
        fixtureControls: false,
      };
    }
    if (capability.reason === 'unsupported') {
      return {
        kind: 'client',
        client: createUnavailableServicesGatewayClient('unsupported'),
        capabilities: [],
        fixtureControls: false,
      };
    }
    return { kind: 'unavailable', condition: capability.reason };
  }
  return {
    kind: 'client',
    client: createRealServicesGatewayClient(source),
    capabilities: capability.capabilities,
    fixtureControls: false,
  };
}

export class GatewayServicesSession {
  private readonly controller: MobileServicesController;

  constructor(client: MobileServicesGatewayClient) {
    this.controller = new MobileServicesController(client);
  }

  getState(): MobileServicesState {
    return this.controller.getState();
  }

  subscribe(listener: (state: MobileServicesState) => void): () => void {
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

export type GatewayServicesEntry =
  | {
      readonly kind: 'view';
      readonly state: MobileServicesState;
      refresh: () => Promise<void>;
    }
  | {
      readonly kind: 'unavailable';
      readonly condition: ProductionEntryCondition;
    };

export function useGatewayServices(
  source: GatewaySource,
  enabled: boolean,
): GatewayServicesEntry {
  const resolution = useMemo(
    () => resolveServicesGatewayEntry(source, enabled),
    [enabled, source],
  );
  const client = resolution.kind === 'client' ? resolution.client : null;
  const [state, setState] = useState<MobileServicesState>(INITIAL_MOBILE_SERVICES_STATE);
  const sessionRef = useRef<GatewayServicesSession | null>(null);

  useEffect(() => {
    if (!client) {
      sessionRef.current = null;
      setState(INITIAL_MOBILE_SERVICES_STATE);
      return undefined;
    }
    const session = new GatewayServicesSession(client);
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
