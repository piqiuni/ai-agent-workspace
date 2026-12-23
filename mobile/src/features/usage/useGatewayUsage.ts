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
  const controllerRef = useRef<MobileUsageController | null>(null);

  useEffect(() => {
    if (!client) {
      controllerRef.current = null;
      setState({ ...INITIAL_MOBILE_USAGE_STATE, range: initialRange });
      return undefined;
    }
    const controller = new MobileUsageController(client);
    controllerRef.current = controller;
    setState({ ...controller.getState(), range: initialRange });
    const unsubscribe = controller.subscribe(setState);
    void controller.load(initialRange);
    return () => {
      unsubscribe();
      if (controllerRef.current === controller) controllerRef.current = null;
      void controller.dispose();
    };
  }, [client, initialRange]);

  const reload = useCallback(
    (range?: MobileUsageRange) => controllerRef.current?.load(range) ?? Promise.resolve(),
    [],
  );

  if (resolution.kind === 'unavailable') {
    return { kind: 'unavailable', condition: resolution.condition };
  }
  return { kind: 'view', state, reload };
}
