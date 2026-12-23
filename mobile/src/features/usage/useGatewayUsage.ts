import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { GatewaySource, GatewaySourceCapability } from '../connect';
import {
  classifyProductionEntryCondition,
  type ProductionEntryCondition,
} from '../connect/productionEntryMatrix';
import {
  createRealUsageGatewayClient,
  createUnavailableUsageGatewayClient,
  resolveMobileUsageCapability,
} from './realGatewayClient';
import { MobileUsageController } from './usageController';
import {
  INITIAL_MOBILE_USAGE_STATE,
  type MobileUsageGatewayClient,
  type MobileUsageRange,
  type MobileUsageState,
} from './types';

export type UsageGatewayResolution =
  | {
      readonly kind: 'client';
      readonly client: MobileUsageGatewayClient;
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

export function resolveUsageGatewayEntry(
  source: unknown,
  enabled: boolean,
): UsageGatewayResolution {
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
  const capability = resolveMobileUsageCapability(source.capabilities);
  if (!capability.ok) {
    if (capability.reason === 'permission-denied') {
      return {
        kind: 'client',
        client: createUnavailableUsageGatewayClient('permission-denied'),
        capabilities: [],
        fixtureControls: false,
      };
    }
    if (capability.reason === 'unsupported') {
      return {
        kind: 'client',
        client: createUnavailableUsageGatewayClient('unsupported'),
        capabilities: [],
        fixtureControls: false,
      };
    }
    return { kind: 'unavailable', condition: capability.reason };
  }
  return {
    kind: 'client',
    client: createRealUsageGatewayClient(source),
    capabilities: capability.capabilities,
    fixtureControls: false,
  };
}

export class GatewayUsageSession {
  private readonly controller: MobileUsageController;
  private readonly initialRange: MobileUsageRange;
  private state: MobileUsageState;

  constructor(client: MobileUsageGatewayClient, initialRange: MobileUsageRange = '7d') {
    this.controller = new MobileUsageController(client);
    this.initialRange = initialRange;
    this.state = Object.freeze({ ...this.controller.getState(), range: initialRange });
  }

  getState(): MobileUsageState {
    return this.state;
  }

  subscribe(listener: (state: MobileUsageState) => void): () => void {
    return this.controller.subscribe((next) => {
      this.state = next;
      listener(next);
    });
  }

  start(): Promise<void> {
    return this.controller.load(this.initialRange);
  }

  load(range?: MobileUsageRange): Promise<void> {
    return range === undefined ? this.controller.refresh() : this.controller.load(range);
  }

  async dispose(): Promise<void> {
    await this.controller.dispose();
  }
}

export type GatewayUsageEntry =
  | {
      readonly kind: 'view';
      readonly state: MobileUsageState;
      reload: (range?: MobileUsageRange) => Promise<void>;
    }
  | {
      readonly kind: 'unavailable';
      readonly condition: ProductionEntryCondition;
    };

export function useGatewayUsage(
  source: GatewaySource,
  enabled: boolean,
  initialRange: MobileUsageRange = '7d',
): GatewayUsageEntry {
  const resolution = useMemo(
    () => resolveUsageGatewayEntry(source, enabled),
    [enabled, source],
  );
  const client = resolution.kind === 'client' ? resolution.client : null;
  const [state, setState] = useState<MobileUsageState>(() => ({
    ...INITIAL_MOBILE_USAGE_STATE,
    range: initialRange,
  }));
  const sessionRef = useRef<GatewayUsageSession | null>(null);

  useEffect(() => {
    if (!client) {
      sessionRef.current = null;
      setState({ ...INITIAL_MOBILE_USAGE_STATE, range: initialRange });
      return undefined;
    }
    const session = new GatewayUsageSession(client, initialRange);
    sessionRef.current = session;
    setState(session.getState());
    const unsubscribe = session.subscribe(setState);
    void session.start();
    return () => {
      unsubscribe();
      if (sessionRef.current === session) sessionRef.current = null;
      void session.dispose();
    };
  }, [client, initialRange]);

  const reload = useCallback(
    (range?: MobileUsageRange) => sessionRef.current?.load(range) ?? Promise.resolve(),
    [],
  );

  if (resolution.kind === 'unavailable') {
    return { kind: 'unavailable', condition: resolution.condition };
  }
  return { kind: 'view', state, reload };
}
