import type {
  GatewaySource,
  GatewaySourceRealReady,
} from '../connect';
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
}

function sourceScope(source: GatewaySource): string | null {
  if (source.mode === 'demo') return 'demo';
  const gatewayId = source.gateway?.id;
  const deviceId = source.deviceId;
  return gatewayId && deviceId ? `real:${gatewayId}:${deviceId}` : null;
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
  #scopeKey: string | null = null;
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
        this.#install(client, 'demo', 'demo');
      }
      return this.#controller;
    }
    if (isTerminalSource(source)) return this.#disposeCurrent();

    const scope = sourceScope(source);
    if (source.mode === 'real-ready') {
      if (scope === null) return this.#disposeCurrent();
      if (this.#kind !== 'real' || this.#scopeKey !== scope || !this.#controller) {
        this.#disposeCurrent();
        const binding = (this.#factories.createReal ?? ((ready) => new GatewayModelClientBinding(ready)))(
          source,
        );
        this.#realBinding = binding;
        this.#install(binding, 'real', scope);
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
    if (this.#kind === 'real' && this.#scopeKey === scope && this.#controller) {
      this.#realBinding?.clearSource();
      return this.#controller;
    }
    if (this.#kind === 'real' && this.#scopeKey !== scope) {
      this.#disposeCurrent();
    }
    return null;
  }

  dispose(): void {
    this.#disposeCurrent();
  }

  #install(
    client: MobileModelGatewayClient,
    kind: 'real' | 'demo',
    scopeKey: string,
  ): void {
    const controller = new MobileModelController(client);
    this.#controller = controller;
    this.#kind = kind;
    this.#scopeKey = scopeKey;
    this.#lastReadyEpoch = null;
    void controller.start();
  }

  #disposeCurrent(): null {
    const controller = this.#controller;
    this.#controller = null;
    this.#realBinding?.clearSource();
    this.#realBinding = null;
    this.#kind = null;
    this.#scopeKey = null;
    this.#lastReadyEpoch = null;
    this.#lastRealMode = null;
    if (controller) void controller.dispose();
    return null;
  }
}
