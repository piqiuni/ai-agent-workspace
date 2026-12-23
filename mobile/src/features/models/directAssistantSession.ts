import type {
  GatewaySource,
  GatewaySourceRealReady,
} from '../connect';
import {
  assistantRecoveryScopeFromGatewaySource,
  assistantRecoveryScopeKey,
  createModelPendingRecoveryJournal,
  createOperationRecoveryJournal,
  operationRecoveryScopeFromGatewaySource,
  sameOperationRecoveryScope,
  type OperationRecoveryJournal,
  type OperationRecoveryScope,
} from '../recovery';
import { GatewayModelClientBinding } from './gatewayModelClient';
import { createFixtureModelGateway } from './fixtureGateway';
import { MobileModelController } from './modelController';
import type { MobileModelGatewayClient } from './types';

export interface DirectAssistantClientHandle extends MobileModelGatewayClient {
  readonly connected: boolean;
  setSource(source: GatewaySourceRealReady): void;
  clearSource(): void;
}

export interface DirectAssistantSessionFactories {
  readonly createReal?: (source: GatewaySourceRealReady) => DirectAssistantClientHandle;
  readonly createDemo?: () => MobileModelGatewayClient;
  readonly createJournal?: (
    scope: OperationRecoveryScope,
  ) => OperationRecoveryJournal | null;
  readonly now?: () => number;
}

function legacyIdentityKey(source: GatewaySource): string | null {
  if (source.mode === 'demo') return 'demo';
  const gatewayId = source.gateway?.id;
  const deviceId = source.deviceId;
  if (!gatewayId || !deviceId) return null;
  return JSON.stringify(['legacy', gatewayId, deviceId]);
}

function legacyRuntimeScopeKey(source: GatewaySource): string | null {
  const identity = legacyIdentityKey(source);
  if (!identity || source.mode !== 'real-ready') return identity;
  return JSON.stringify([identity, source.connection.capabilitySetDigest]);
}

function isTerminalSource(source: GatewaySource): boolean {
  return (
    source.mode === 'real-not-ready' &&
    (source.reason === 'revoked' ||
      source.reason === 'auth-rejected' ||
      source.reason === 'incompatible')
  );
}

export class DirectAssistantSession {
  readonly #factories: DirectAssistantSessionFactories;
  #controller: MobileModelController | null = null;
  #realBinding: DirectAssistantClientHandle | null = null;
  #kind: 'real' | 'demo' | null = null;
  #runtimeScopeKey: string | null = null;
  #operationScope: OperationRecoveryScope | null = null;
  #legacyIdentityKey: string | null = null;
  #lastReadyEpoch: string | null = null;
  #lastRealMode: 'ready' | 'not-ready' | null = null;

  constructor(factories: DirectAssistantSessionFactories = {}) {
    this.#factories = factories;
  }

  sync(source: GatewaySource): MobileModelController | null {
    if (source.mode === 'demo') {
      if (this.#kind !== 'demo' || !this.#controller) {
        this.#disposeCurrent();
        const client = (this.#factories.createDemo ?? createFixtureModelGateway)();
        this.#install(client, 'demo', 'demo', null, 'demo');
      }
      return this.#controller;
    }
    if (isTerminalSource(source)) return this.#disposeCurrent();

    if (source.mode === 'real-ready') {
      const assistantScope = assistantRecoveryScopeFromGatewaySource(source);
      const operationScope =
        assistantScope === null
          ? null
          : Object.freeze({
              gatewayId: assistantScope.gatewayId,
              deviceId: assistantScope.deviceId,
              userScope: assistantScope.userScope,
            });
      const runtimeKey = assistantScope
        ? assistantRecoveryScopeKey(assistantScope)
        : legacyRuntimeScopeKey(source);
      const identityKey = legacyIdentityKey(source);
      if (runtimeKey === null) return this.#disposeCurrent();
      if (
        this.#kind !== 'real' ||
        this.#runtimeScopeKey !== runtimeKey ||
        !this.#controller
      ) {
        this.#disposeCurrent();
        const binding = (this.#factories.createReal ?? ((ready) => new GatewayModelClientBinding(ready)))(
          source,
        );
        this.#realBinding = binding;
        this.#install(binding, 'real', runtimeKey, operationScope, identityKey);
        this.#lastReadyEpoch = source.connection.connectionEpoch;
        this.#lastRealMode = 'ready';
        return this.#controller;
      }
      if (!this.#realBinding) return null;
      if (!this.#realBinding.connected) this.#realBinding.setSource(source);
      const shouldResume =
        this.#lastRealMode === 'not-ready' ||
        (this.#lastReadyEpoch !== null &&
          this.#lastReadyEpoch !== source.connection.connectionEpoch);
      this.#lastReadyEpoch = source.connection.connectionEpoch;
      this.#lastRealMode = 'ready';
      if (shouldResume) void this.#controller.resume();
      return this.#controller;
    }

    this.#lastRealMode = 'not-ready';
    if (this.#kind === 'demo') this.#disposeCurrent();
    const retainedScope = operationRecoveryScopeFromGatewaySource(source);
    const retainedLegacy = legacyIdentityKey(source);
    const sameScope =
      retainedScope !== null
        ? sameOperationRecoveryScope(this.#operationScope, retainedScope)
        : this.#operationScope === null &&
          retainedLegacy === this.#legacyIdentityKey;
    if (this.#kind === 'real' && sameScope && this.#controller) {
      this.#realBinding?.clearSource();
      return this.#controller;
    }
    if (this.#kind === 'real') this.#disposeCurrent();
    return null;
  }

  dispose(): void {
    this.#disposeCurrent();
  }

  #install(
    client: MobileModelGatewayClient,
    kind: 'real' | 'demo',
    runtimeScopeKey: string,
    operationScope: OperationRecoveryScope | null,
    identityKey: string | null,
  ): void {
    const journal =
      kind === 'real' && operationScope
        ? (this.#factories.createJournal ?? createOperationRecoveryJournal)(
            operationScope,
          )
        : null;
    const controller = new MobileModelController(client, {
      ...(journal
        ? {
            pendingJournal: createModelPendingRecoveryJournal(journal, {
              ...(this.#factories.now ? { now: this.#factories.now } : {}),
            }),
          }
        : {}),
    });
    this.#controller = controller;
    this.#kind = kind;
    this.#runtimeScopeKey = runtimeScopeKey;
    this.#operationScope = operationScope;
    this.#legacyIdentityKey = identityKey;
    this.#lastReadyEpoch = null;
    void controller.start();
  }

  #disposeCurrent(): null {
    const controller = this.#controller;
    this.#controller = null;
    this.#realBinding?.clearSource();
    this.#realBinding = null;
    this.#kind = null;
    this.#runtimeScopeKey = null;
    this.#operationScope = null;
    this.#legacyIdentityKey = null;
    this.#lastReadyEpoch = null;
    this.#lastRealMode = null;
    if (controller) void controller.dispose();
    return null;
  }
}
