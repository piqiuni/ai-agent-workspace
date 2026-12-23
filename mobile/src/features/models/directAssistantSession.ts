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
import { MobileModelController } from './modelController';
import type { MobileModelGatewayClient } from './types';
import { demoRuntime } from '@sovrel-mobile-demo/runtime';

export interface DirectAssistantClientHandle extends MobileModelGatewayClient {
  readonly connected: boolean;
  setSource(source: GatewaySourceRealReady): void;
  clearSource(): void;
}

export interface DirectAssistantSessionFactories {
  readonly createReal?: (source: GatewaySourceRealReady) => DirectAssistantClientHandle;
  readonly createDemo?: () => MobileModelGatewayClient | null;
  readonly createJournal?: (
    scope: OperationRecoveryScope,
  ) => OperationRecoveryJournal | null;
  readonly now?: () => number;
}

function isTerminalSource(source: GatewaySource): boolean {
  if (source.mode !== 'real-not-ready') return false;
  const reason = String(source.reason);
  const errorCode = source.error?.code ?? '';
  return (
    reason === 'revoked' ||
    reason === 'auth-rejected' ||
    reason === 'incompatible' ||
    reason === 'permission-denied' ||
    reason === 'unsupported' ||
    reason === 'unknown' ||
    errorCode === 'revoked' ||
    errorCode === 'auth-rejected' ||
    errorCode === 'incompatible' ||
    errorCode === 'permission-denied' ||
    errorCode === 'unsupported-capability' ||
    errorCode === 'unsupported-method' ||
    errorCode === 'unknown'
  );
}

export class DirectAssistantSession {
  readonly #factories: DirectAssistantSessionFactories;
  #controller: MobileModelController | null = null;
  #realBinding: DirectAssistantClientHandle | null = null;
  #kind: 'real' | 'demo' | null = null;
  #runtimeScopeKey: string | null = null;
  #operationScope: OperationRecoveryScope | null = null;
  #lastReadyEpoch: string | null = null;
  #lastRealMode: 'ready' | 'not-ready' | null = null;

  constructor(factories: DirectAssistantSessionFactories = {}) {
    this.#factories = factories;
  }

  sync(source: GatewaySource): MobileModelController | null {
    if (source.mode === 'demo') {
      if (this.#kind !== 'demo' || !this.#controller) {
        this.#disposeCurrent();
        const client =
          (this.#factories.createDemo ?? (() => demoRuntime.createDirectAssistantClient()))();
        if (!client) return null;
        this.#install(client, 'demo', 'demo', null);
      }
      return this.#controller;
    }
    if (isTerminalSource(source)) return this.#disposeCurrent();

    if (source.mode === 'real-ready') {
      const assistantScope = assistantRecoveryScopeFromGatewaySource(source);
      if (!assistantScope) return this.#disposeCurrent();
      const operationScope: OperationRecoveryScope = Object.freeze({
        gatewayId: assistantScope.gatewayId,
        deviceId: assistantScope.deviceId,
        userScope: assistantScope.userScope,
      });
      const runtimeKey = assistantRecoveryScopeKey(assistantScope);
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
        this.#install(binding, 'real', runtimeKey, operationScope);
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
    if (
      this.#kind === 'real' &&
      sameOperationRecoveryScope(this.#operationScope, retainedScope) &&
      this.#controller
    ) {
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
    this.#lastReadyEpoch = null;
    this.#lastRealMode = null;
    if (controller) void controller.dispose();
    return null;
  }
}
