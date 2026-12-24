import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { GatewaySource, GatewaySourceCapability } from '../connect';
import {
  classifyProductionEntryCondition,
  type ProductionEntryCondition,
} from '../connect/productionEntryMatrix';
import {
  createRealTemplatesGatewayClient,
  createUnavailableTemplatesGatewayClient,
  resolveMobileTemplatesCapability,
} from './realGatewayClient';
import { MobileTemplateController } from './templateController';
import {
  INITIAL_MOBILE_TEMPLATE_STATE,
  type MobileTemplateGatewayClient,
  type MobileTemplateState,
} from './types';

export type TemplatesGatewayResolution =
  | {
      readonly kind: 'client';
      readonly client: MobileTemplateGatewayClient;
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

export function resolveTemplatesGatewayEntry(
  source: unknown,
  enabled: boolean,
): TemplatesGatewayResolution {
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
  const capability = resolveMobileTemplatesCapability(source.capabilities);
  if (!capability.ok) {
    if (capability.reason === 'permission-denied') {
      return {
        kind: 'client',
        client: createUnavailableTemplatesGatewayClient('permission-denied'),
        capabilities: [],
        fixtureControls: false,
      };
    }
    if (capability.reason === 'unsupported') {
      return {
        kind: 'client',
        client: createUnavailableTemplatesGatewayClient('unsupported'),
        capabilities: [],
        fixtureControls: false,
      };
    }
    return { kind: 'unavailable', condition: capability.reason };
  }
  return {
    kind: 'client',
    client: createRealTemplatesGatewayClient(source),
    capabilities: capability.capabilities,
    fixtureControls: false,
  };
}

export class GatewayTemplatesSession {
  private readonly controller: MobileTemplateController;

  constructor(client: MobileTemplateGatewayClient) {
    this.controller = new MobileTemplateController(client);
  }

  getState(): MobileTemplateState {
    return this.controller.getState();
  }

  subscribe(listener: (state: MobileTemplateState) => void): () => void {
    return this.controller.subscribe(listener);
  }

  start(): Promise<void> {
    return this.controller.load();
  }

  refresh(): Promise<void> {
    return this.controller.refresh();
  }

  selectForDraft(templateId: string): string | null {
    return this.controller.selectForDraft(templateId);
  }

  async dispose(): Promise<void> {
    await this.controller.dispose();
  }
}

export type GatewayTemplatesEntry =
  | {
      readonly kind: 'view';
      readonly state: MobileTemplateState;
      refresh: () => Promise<void>;
      selectForDraft: (templateId: string) => string | null;
    }
  | {
      readonly kind: 'unavailable';
      readonly condition: ProductionEntryCondition;
    };

export function useGatewayTemplates(
  source: GatewaySource,
  enabled: boolean,
): GatewayTemplatesEntry {
  const resolution = useMemo(
    () => resolveTemplatesGatewayEntry(source, enabled),
    [enabled, source],
  );
  const client = resolution.kind === 'client' ? resolution.client : null;
  const [state, setState] = useState<MobileTemplateState>(INITIAL_MOBILE_TEMPLATE_STATE);
  const sessionRef = useRef<GatewayTemplatesSession | null>(null);

  useEffect(() => {
    if (!client) {
      sessionRef.current = null;
      setState(INITIAL_MOBILE_TEMPLATE_STATE);
      return undefined;
    }
    const session = new GatewayTemplatesSession(client);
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

  const selectForDraft = useCallback(
    (templateId: string) => sessionRef.current?.selectForDraft(templateId) ?? null,
    [],
  );

  if (resolution.kind === 'unavailable') {
    return { kind: 'unavailable', condition: resolution.condition };
  }
  return { kind: 'view', state, refresh, selectForDraft };
}
