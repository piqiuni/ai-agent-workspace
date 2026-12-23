import { useEffect, useRef, useState } from 'react';
import type { GatewaySource } from '../connect';
import type { ScenarioId } from '../../domain/types';
import { clearsRecoveryCacheOnInvalidation } from '../recovery';
import { createFixtureInboxGateway } from './fixtureGateway';
import { InboxController, MemoryInboxRecoveryStore } from './inboxController';
import {
  createRealInboxGatewayClient,
  createUnavailableInboxGatewayClient,
  inboxNotReadyErrorCode,
  inboxLegacyPartitionKey,
  inboxPartitionKey,
} from './realGatewayClient';
import {
  createUnreadableInboxRecoveryStore,
  loadSecureInboxRecoveryStore,
} from './secureRecoveryStore';
import {
  EMPTY_INBOX_STATE,
  type InboxConfirmationProvider,
  type InboxGatewayClient,
  type InboxRecoveryStore,
  type InboxState,
} from './types';

const demoRecoveryByPartition = new Map<string, MemoryInboxRecoveryStore>();

function demoRecoveryFor(partition: string): MemoryInboxRecoveryStore {
  const existing = demoRecoveryByPartition.get(partition);
  if (existing) return existing;
  const created = new MemoryInboxRecoveryStore();
  demoRecoveryByPartition.set(partition, created);
  return created;
}

function createDynamicInboxClient(
  readSource: () => GatewaySource,
  scenarioId: ScenarioId,
): InboxGatewayClient {
  const demo = createFixtureInboxGateway(scenarioId);
  const realClients = new WeakMap<object, InboxGatewayClient>();
  const unavailableClients = new Map<string, InboxGatewayClient>();
  const resolve = (): InboxGatewayClient => {
    const source = readSource();
    if (source.mode === 'demo') return demo;
    if (source.mode === 'real-ready') {
      const cached = realClients.get(source);
      if (cached) return cached;
      const client = createRealInboxGatewayClient(source);
      realClients.set(source, client);
      return client;
    }
    const code = inboxNotReadyErrorCode(source);
    const cached = unavailableClients.get(code);
    if (cached) return cached;
    const client = createUnavailableInboxGatewayClient(code);
    unavailableClients.set(code, client);
    return client;
  };
  return {
    list: (input) => resolve().list(input),
    submit: (input) => resolve().submit(input),
    resolveOperation: async (input) => {
      const client = resolve();
      return client.resolveOperation
        ? client.resolveOperation(input)
        : Object.freeze({
            operationId: input.operationId,
            state: 'unavailable' as const,
            errorCode: 'operation_status_unavailable',
          });
    },
  };
}

export function useGatewayInbox(
  connectSource: GatewaySource,
  scenarioId: ScenarioId,
  confirmation: InboxConfirmationProvider,
): {
  readonly state: InboxState;
  readonly controller: InboxController | null;
  refresh: () => Promise<void>;
} {
  const [state, setState] = useState<InboxState>(EMPTY_INBOX_STATE);
  const controllerRef = useRef<InboxController | null>(null);
  const sourceRef = useRef(connectSource);
  const previousSourceRef = useRef<GatewaySource | null>(null);
  const previousPartitionRef = useRef<string | null>(null);
  sourceRef.current = connectSource;
  const partition = inboxPartitionKey(connectSource, scenarioId);

  useEffect(() => {
    let cancelled = false;
    let controller: InboxController | null = null;
    let unsubscribe = (): void => undefined;
    const attach = (recovery: InboxRecoveryStore): void => {
      if (cancelled) return;
      const next = new InboxController({
        client: createDynamicInboxClient(() => sourceRef.current, scenarioId),
        confirmation,
        recovery,
      });
      controller = next;
      controllerRef.current = next;
      setState(next.getState());
      unsubscribe = next.subscribe(setState);
      void next.load().then(() => {
        if (sourceRef.current.mode === 'demo' && scenarioId === 'offline') {
          next.markOffline();
        }
      });
    };
    if (partition.startsWith('demo:')) {
      attach(demoRecoveryFor(partition));
    } else if (partition === 'blocked:unscoped') {
      attach(createUnreadableInboxRecoveryStore());
    } else {
      controllerRef.current = null;
      setState((current) =>
        current.items.length === 0 && current.phase === 'loading'
          ? current
          : { ...EMPTY_INBOX_STATE, phase: 'loading' },
      );
      void loadSecureInboxRecoveryStore(
        partition,
        undefined,
        inboxLegacyPartitionKey(connectSource),
      ).then(attach);
    }
    return () => {
      cancelled = true;
      unsubscribe();
      if (controller && controllerRef.current === controller) controllerRef.current = null;
      if (controller) void controller.dispose();
    };
  }, [confirmation, partition, scenarioId]);

  useEffect(() => {
    const previousSource = previousSourceRef.current;
    const previousPartition = previousPartitionRef.current;
    previousSourceRef.current = connectSource;
    previousPartitionRef.current = partition;
    if (
      previousSource === null ||
      previousSource === connectSource ||
      previousPartition !== partition
    ) {
      return undefined;
    }
    const controller = controllerRef.current;
    if (!controller) return undefined;
    if (connectSource.mode === 'real-not-ready') {
      controller.markOffline({
        clearCache:
          connectSource.reason === 'revoked' ||
          connectSource.reason === 'auth-rejected' ||
          connectSource.reason === 'incompatible',
      });
      return undefined;
    }
    void controller.refresh();
    return undefined;
  }, [connectSource, partition]);

  useEffect(() => {
    if (connectSource.mode !== 'real-ready') return undefined;
    return connectSource.subscribeInvalidation((event) => {
      controllerRef.current?.markOffline({
        clearCache: clearsRecoveryCacheOnInvalidation(event.reason),
      });
    });
  }, [connectSource]);

  return {
    state,
    controller: controllerRef.current,
    refresh: () => controllerRef.current?.refresh() ?? Promise.resolve(),
  };
}
