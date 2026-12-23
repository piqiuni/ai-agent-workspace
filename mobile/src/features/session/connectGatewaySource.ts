import {
  gatewayIdentityKey,
  parseGatewayIdentity,
  type GatewayIdentity,
} from '../work/gatewayIdentity';
import { createRealWorkGatewayClient } from '../work/realGatewayClient';
import type { ScenarioId } from '../../domain/types';
import { createRealSessionGatewayClient } from './realGatewayClient';
import type { WorkGatewayClient } from '../work/types';
import type {
  GatewaySource,
  GatewaySourceInvalidationReason,
  GatewaySourceNotReadyReason,
  ReadyGatewaySource,
} from './gatewaySource';
import type { SessionStageGatewayClient } from './types';
import { demoRuntime } from '@sovrel-mobile-demo/runtime';

export interface ConnectGatewaySourceAdapterFactories {
  createWorkClient(source: unknown): WorkGatewayClient;
  createSessionClient(source: unknown): SessionStageGatewayClient;
}

const REQUIRED_WORK_METHODS = Object.freeze({
  'sessions.work.snapshot': 'read',
  'sessions.work.follow': 'stream',
} as const);

const REQUIRED_SESSION_METHODS = Object.freeze({
  ...REQUIRED_WORK_METHODS,
  'sessions.snapshot': 'read',
  'sessions.history': 'read',
  'sessions.follow': 'stream',
} as const);

const REQUIRED_COMPOSER_METHODS = Object.freeze({
  'sessions.input.snapshot': 'read',
  'sessions.send': 'operation',
  'sessions.interrupt': 'operation',
} as const);

type CapabilityCheck =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: 'unsupported' | 'incompatible' | 'unknown';
      readonly errorCode: string;
    };

function checkRealCapabilities(
  rawCapabilities: unknown,
  requiredMethods: Readonly<Record<string, 'read' | 'stream' | 'operation'>>,
): CapabilityCheck {
  if (!Array.isArray(rawCapabilities)) {
    return { ok: false, reason: 'unsupported', errorCode: 'unsupported-capability' };
  }
  const capabilities = rawCapabilities.filter(isRecord);
  const sessions = capabilities.filter((entry) => entry.id === 'core.sessions');
  if (sessions.length === 0) {
    return { ok: false, reason: 'unsupported', errorCode: 'unsupported-capability' };
  }
  const supported = sessions.filter((entry) => entry.support === 'supported');
  if (supported.length === 0) {
    if (sessions.some((entry) => entry.support === 'unknown')) {
      return { ok: false, reason: 'unknown', errorCode: 'unknown-capability' };
    }
    return { ok: false, reason: 'unsupported', errorCode: 'unsupported-capability' };
  }
  if (supported.some((entry) => entry.revision !== 1)) {
    return { ok: false, reason: 'incompatible', errorCode: 'incompatible' };
  }
  const methods = supported.flatMap((entry) =>
    Array.isArray(entry.methods) ? entry.methods.filter(isRecord) : [],
  );
  for (const [name, safety] of Object.entries(requiredMethods)) {
    const method = methods.find((entry) => entry.name === name);
    if (!method) {
      if (sessions.some((entry) => entry.support === 'unknown')) {
        return { ok: false, reason: 'unknown', errorCode: 'unknown-capability' };
      }
      return { ok: false, reason: 'unsupported', errorCode: 'unsupported-method' };
    }
    if (method.revision !== 1 || method.safety !== safety) {
      return { ok: false, reason: 'incompatible', errorCode: 'incompatible' };
    }
  }
  return { ok: true };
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
  requirement: 'work' | 'session',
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
  const capabilityCheck = checkRealCapabilities(
    source.capabilities,
    requirement === 'work' ? REQUIRED_WORK_METHODS : REQUIRED_SESSION_METHODS,
  );
  if (!capabilityCheck.ok) {
    return {
      state: 'not-ready',
      reason: capabilityCheck.reason,
      errorCode: capabilityCheck.errorCode,
      previousIdentity: identity,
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
  const composerSupported = checkRealCapabilities(
    source.capabilities,
    REQUIRED_COMPOSER_METHODS,
  ).ok;
  return {
    state: 'ready',
    identity,
    work: factories.createWorkClient(source),
    session: factories.createSessionClient(source),
    ...(composerSupported
      ? {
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
        }
      : {}),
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
  fixture: ReadyGatewaySource | null,
  factories: ConnectGatewaySourceAdapterFactories,
  requirement: 'work' | 'session' = 'session',
): GatewaySource {
  if (!isRecord(source)) {
    return {
      state: 'not-ready',
      reason: 'unknown',
      errorCode: 'not-ready',
      previousIdentity: null,
    };
  }
  if (source.mode === 'demo') {
    return (
      fixture ?? {
        state: 'not-ready',
        reason: 'unsupported',
        errorCode: 'demo-disabled',
        previousIdentity: null,
      }
    );
  }
  if (source.mode === 'real-ready') {
    return adaptRealReady(source, factories, requirement);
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
  options: {
    readonly requirement?: 'work' | 'session';
    readonly createDemoSource?: (scenario: ScenarioId) => ReadyGatewaySource | null;
  } = {},
): GatewaySource {
  const fixture = (options.createDemoSource ?? demoRuntime.createGatewaySource)(scenarioId);
  return adaptConnectGatewaySource(
    source,
    fixture,
    {
      createWorkClient: createRealWorkGatewayClient,
      createSessionClient: createRealSessionGatewayClient,
    },
    options.requirement ?? 'session',
  );
}
