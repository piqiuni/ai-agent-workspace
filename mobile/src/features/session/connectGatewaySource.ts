import {
  FIXTURE_GATEWAY_IDENTITY,
  gatewayIdentityKey,
  parseGatewayIdentity,
  type GatewayIdentity,
} from '../work/gatewayIdentity';
import { createFixtureWorkGateway } from '../work/fixtureGateway';
import { createRealWorkGatewayClient } from '../work/realGatewayClient';
import type { ScenarioId } from '../../domain/types';
import { createFixtureSessionGateway } from './fixtureGateway';
import { createRealSessionGatewayClient } from './realGatewayClient';
import type { WorkGatewayClient } from '../work/types';
import type {
  GatewaySource,
  GatewaySourceInvalidationReason,
  GatewaySourceNotReadyReason,
  ReadyGatewaySource,
} from './gatewaySource';
import type { SessionStageGatewayClient } from './types';

export interface ConnectGatewaySourceAdapterFactories {
  createWorkClient(source: unknown): WorkGatewayClient;
  createSessionClient(source: unknown): SessionStageGatewayClient;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function safeCode(value: unknown, fallback: string): string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(value)
    ? value
    : fallback;
}

function mapNotReadyReason(
  reason: unknown,
  errorCode: string,
): GatewaySourceNotReadyReason {
  if (errorCode === 'revoked') return 'revoked';
  if (errorCode === 'auth-rejected') return 'auth-rejected';
  if (errorCode === 'incompatible') return 'incompatible';
  if (errorCode === 'permission-denied') return 'permission-denied';
  if (errorCode === 'unsupported-capability' || errorCode === 'unsupported-method') {
    return 'unsupported';
  }
  if (
    reason === 'initializing' ||
    reason === 'connecting' ||
    reason === 'authenticating' ||
    reason === 'reconnecting' ||
    reason === 'pairing-pending' ||
    reason === 'suspended'
  ) {
    return reason;
  }
  if (
    reason === 'revoked' ||
    reason === 'auth-rejected' ||
    reason === 'incompatible' ||
    reason === 'offline' ||
    reason === 'no-gateway'
  ) {
    return reason;
  }
  if (errorCode === 'offline' || errorCode === 'transport-unavailable') return 'offline';
  return 'unknown';
}

function mapInvalidationReason(value: unknown): GatewaySourceInvalidationReason | null {
  if (
    value === 'disconnected' ||
    value === 'revoked' ||
    value === 'switched' ||
    value === 'replaced' ||
    value === 'offline' ||
    value === 'auth-rejected' ||
    value === 'incompatible'
  ) {
    return value;
  }
  if (value === 'transport-unavailable') return 'offline';
  return null;
}

function previousIdentity(value: unknown): GatewayIdentity | null {
  if (!isRecord(value)) return null;
  return parseGatewayIdentity({
    mode: 'real',
    gatewayId: value.gatewayId,
    connectionEpoch: value.connectionEpoch,
    capabilityDigest: value.capabilitySetDigest,
    deviceId: value.deviceId,
    userScope: value.userScope,
  });
}

function bindInvalidation(
  subscribe: unknown,
  upstream: unknown,
): ReadyGatewaySource['subscribeInvalidation'] {
  if (typeof subscribe !== 'function') return undefined;
  return (listener) =>
    subscribe.call(upstream, (event: unknown) => {
      if (!isRecord(event)) return;
      const reason = mapInvalidationReason(event.reason);
      if (!reason) return;
      listener({
        reason,
        previousIdentity: previousIdentity(event.previousConnection),
      });
    }) as () => void;
}

function adaptRealReady(
  source: Record<string, unknown>,
  factories: ConnectGatewaySourceAdapterFactories,
): GatewaySource {
  const connection = source.connection;
  if (
    !isRecord(connection) ||
    connection.protocolVersion !== 1 ||
    (connection.routeKind !== 'relay' && connection.routeKind !== 'ssh')
  ) {
    return {
      state: 'not-ready',
      reason: 'incompatible',
      errorCode: 'incompatible',
      previousIdentity: null,
    };
  }
  const identity = parseGatewayIdentity({
    mode: 'real',
    gatewayId: connection.gatewayId,
    connectionEpoch: connection.connectionEpoch,
    capabilityDigest: connection.capabilitySetDigest,
    deviceId: connection.deviceId,
    userScope: connection.userScope,
  });
  if (!identity || !gatewayIdentityKey(identity)) {
    return {
      state: 'not-ready',
      reason: 'unknown',
      errorCode: 'not-ready',
      previousIdentity: null,
    };
  }
  if (
    typeof source.request !== 'function' ||
    typeof source.openStream !== 'function'
  ) {
    return {
      state: 'not-ready',
      reason: 'unknown',
      errorCode: 'not-ready',
      previousIdentity: identity,
    };
  }
  return {
    state: 'ready',
    identity,
    work: factories.createWorkClient(source),
    session: factories.createSessionClient(source),
    composerTransport: {
      request: (method, params, options) =>
        (source.request as (...args: unknown[]) => Promise<unknown>)(
          method,
          params,
          options,
        ),
      ...(typeof source.sendBinary === 'function'
        ? {
            sendBinary: (payload: Uint8Array) =>
              (source.sendBinary as (input: Uint8Array) => Promise<void>)(
                payload,
              ),
          }
        : {}),
    },
    fixtureControls: false,
    subscribeInvalidation: bindInvalidation(source.subscribeInvalidation, source),
  };
}

/**
 * Narrow bridge from the connection slice's public GatewaySource union into the
 * client contracts consumed by WorkController and SessionController. The
 * upstream source is validated structurally so this module never imports
 * connection, Relay, E2EE, or transport implementation files.
 */
export function adaptConnectGatewaySource(
  source: unknown,
  fixture: ReadyGatewaySource,
  factories: ConnectGatewaySourceAdapterFactories,
): GatewaySource {
  if (!isRecord(source)) {
    return {
      state: 'not-ready',
      reason: 'unknown',
      errorCode: 'not-ready',
      previousIdentity: null,
    };
  }
  if (source.mode === 'demo') return fixture;
  if (source.mode === 'real-ready') {
    return adaptRealReady(source, factories);
  }
  if (source.mode === 'real-not-ready') {
    const errorCode = safeCode(
      isRecord(source.error) ? source.error.code : undefined,
      'not-ready',
    );
    return {
      state: 'not-ready',
      reason: mapNotReadyReason(source.reason, errorCode),
      errorCode,
      previousIdentity: previousIdentity(source.previousConnection),
    };
  }
  return {
    state: 'not-ready',
    reason: 'unknown',
    errorCode: 'not-ready',
    previousIdentity: null,
  };
}

/**
 * Explicitly maps the connection slice's source into the Work/Session client
 * contracts. Only the connection slice's explicit `demo` mode selects fixture
 * data; every non-ready real state remains non-ready.
 */
export function createMobileGatewaySource(
  source: unknown,
  scenarioId: ScenarioId,
): GatewaySource {
  const fixture: ReadyGatewaySource = {
    state: 'ready',
    identity: FIXTURE_GATEWAY_IDENTITY,
    work: createFixtureWorkGateway(scenarioId),
    session: createFixtureSessionGateway(scenarioId),
    fixtureControls: true,
  };
  return adaptConnectGatewaySource(source, fixture, {
    createWorkClient: createRealWorkGatewayClient,
    createSessionClient: createRealSessionGatewayClient,
  });
}
