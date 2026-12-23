import {
  NativeSecurityError,
  type MobilePlatform,
  type NativeSecurityAdapter,
  type RelayCredentialStatus,
} from '../../security/contracts';
import {
  E2eeAdapterError,
  ProtocolAdapterError,
  isOpaqueUserScope,
  type MobileE2eeFactory,
  type MobileProtocolClient,
  type MobileProtocolClientFactory,
  type MobileProtocolSubscription,
} from '../../transport/e2eeContracts';
import type { RelayDialer } from '../../transport/relay/relayTransport';
import type { ConnectionMetadataStore } from './connectionStore';
import type { ConnectionEvent } from './connectionState';
import type {
  GatewayStreamCursor,
  GatewayStreamSubscription,
} from './gatewaySource';
import { GatewaySourceError } from './gatewaySourceErrors';
import type { GatewayRouteChannel, SshRouteDialer } from './routeDialer';
import { RelayTransportError } from '../../transport/relay/relayTransport';
import type {
  AutomaticConnectionBlock,
  ConnectionScheduler,
  ConnectionFailure,
  ConnectionFailureCode,
  ConnectionState,
  GatewayProtocolReady,
  ProtocolCapabilityView,
  ProtocolMethodView,
  ReconnectPolicy,
} from './types';

const CREDENTIAL_REFRESH_LEAD_MS = 5 * 60_000;
const CREDENTIAL_REFRESH_RETRY_MS = 30_000;

interface ConnectionControllerDependencies {
  readonly security: NativeSecurityAdapter;
  readonly relay: RelayDialer;
  readonly sshRoute?: SshRouteDialer;
  readonly e2ee: MobileE2eeFactory;
  readonly protocol: MobileProtocolClientFactory;
  readonly store: ConnectionMetadataStore;
  readonly platform: MobilePlatform;
  readonly now?: () => number;
  readonly randomBytes?: (length: number) => Uint8Array;
  readonly scheduler?: ConnectionScheduler;
  readonly reconnectPolicy?: ReconnectPolicy;
  readonly handshakeTimeoutMs?: number;
  readonly onMetadataError?: () => void;
  readonly onAuthorizationRevoked?: () => Promise<void> | void;
  readonly automaticConnectionBlock?: () => AutomaticConnectionBlock | null |
    Promise<AutomaticConnectionBlock | null>;
}

class AttemptCancelled extends Error {}
class AttemptTimeout extends Error {
  readonly domain: 'e2ee' | 'protocol';

  constructor(domain: 'e2ee' | 'protocol') {
    super('attempt_timeout');
    this.domain = domain;
  }
}

function uuidFromRandomBytes(bytes: Uint8Array): string {
  if (bytes.byteLength !== 16) throw new NativeSecurityError('native_security_unavailable');
  const value = Uint8Array.from(bytes);
  value[6] = ((value[6] ?? 0) & 0x0f) | 0x40;
  value[8] = ((value[8] ?? 0) & 0x3f) | 0x80;
  const hex = [...value].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function defaultRandomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  const cryptoImpl = (globalThis as unknown as {
    crypto?: { getRandomValues?: (target: Uint8Array) => Uint8Array };
  }).crypto;
  if (!cryptoImpl?.getRandomValues) {
    throw new NativeSecurityError('native_security_unavailable');
  }
  return cryptoImpl.getRandomValues(bytes);
}

function classifyConnectionFailure(error: unknown, at: number): ConnectionFailure {
  const make = (code: ConnectionFailureCode, retryable: boolean): ConnectionFailure =>
    Object.freeze({ code, retryable, at });
  if (error instanceof NativeSecurityError) {
    if (error.code === 'gateway_verification_failed') {
      return make('gateway_fingerprint_mismatch', false);
    }
    if (error.code === 'identity_unavailable' || error.code === 'invalid_opaque_handle') {
      return make('identity_unavailable', false);
    }
    return make('native_security_unavailable', false);
  }
  if (error instanceof RelayTransportError) {
    switch (error.code) {
      case 'join_rejected':
        return make('relay_join_rejected', false);
      case 'route_not_found':
        return make('relay_route_not_found', true);
      case 'role_occupied':
        return make('relay_role_occupied', false);
      case 'counterpart_offline':
        return make('relay_counterpart_offline', true);
      case 'slow_consumer':
        return make('relay_slow_consumer', true);
      case 'heartbeat_timeout':
        return make('relay_heartbeat_timeout', true);
      case 'capacity_exceeded':
        return make('relay_capacity_exceeded', true);
      case 'control_unavailable':
        return make('relay_control_unavailable', true);
      case 'protocol_error':
        return make('relay_protocol_error', false);
      case 'access_revoked':
        return make('authorization_revoked', false);
      case 'message_too_large':
        return make('relay_protocol_error', false);
      case 'join_timeout':
      case 'transport_offline':
        return make('transport_offline', true);
    }
  }
  if (error instanceof E2eeAdapterError) {
    if (error.code === 'identity_mismatch') return make('e2ee_identity_mismatch', false);
    if (error.code === 'session_closed') return make('transport_offline', true);
    if (error.code === 'native_e2ee_unavailable') {
      return make('native_security_unavailable', false);
    }
    return make('e2ee_handshake_failed', false);
  }
  if (error instanceof ProtocolAdapterError) {
    if (error.code === 'protocol_incompatible') return make('protocol_incompatible', false);
    if (error.code === 'authorization_revoked') return make('authorization_revoked', false);
    if (error.code === 'protocol_auth_rejected') return make('protocol_auth_rejected', false);
    return make('transport_offline', true);
  }
  if (error instanceof AttemptTimeout) {
    return error.domain === 'e2ee'
      ? make('e2ee_handshake_failed', false)
      : make('protocol_incompatible', false);
  }
  if (isRecord(error) && typeof error.code === 'string' && error.code.startsWith('ssh_')) {
    switch (error.code) {
      case 'ssh_authorization_revoked':
      case 'ssh_session_revoked':
        return make('authorization_revoked', false);
      case 'ssh_authorization_rejected':
        return make('protocol_auth_rejected', false);
      case 'ssh_native_connect_failed':
        return make('transport_offline', true);
      case 'ssh_policy_invalid':
      case 'ssh_credential_handle_invalid':
      case 'ssh_authorization_context_invalid':
      case 'ssh_tunnel_url_invalid':
        return make('invalid_dependency', false);
      case 'ssh_tunnel_close_failed':
        return make('ssh_tunnel_close_failed', false);
      case 'ssh_session_already_active':
      default:
        return make('route_unavailable', false);
    }
  }
  return make('unknown', false);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateProtocolReady(value: GatewayProtocolReady): GatewayProtocolReady {
  if (
    value.protocolVersion !== 1 ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      value.connectionId,
    ) ||
    !value.connectionEpoch.trim() ||
    value.connectionEpoch.length > 160 ||
    !/^[0-9a-f]{64}$/.test(value.capabilitySetDigest) ||
    !value.gatewayVersion.trim() ||
    value.gatewayVersion.length > 128 ||
    !Array.isArray(value.features) ||
    value.features.some((feature) => typeof feature !== 'string' || feature.length > 160) ||
    !Array.isArray(value.capabilities)
  ) {
    throw new ProtocolAdapterError('protocol_incompatible');
  }
  const ids = new Set<string>();
  const capabilities = value.capabilities.map((capability) => {
    const methods: readonly ProtocolMethodView[] = Array.isArray(capability.methods)
      ? (capability.methods as readonly ProtocolMethodView[])
      : [];
    if (
      typeof capability.id !== 'string' ||
      !capability.id ||
      capability.id.length > 120 ||
      ids.has(capability.id) ||
      !Number.isSafeInteger(capability.revision) ||
      capability.revision <= 0 ||
      !['supported', 'unsupported', 'unknown'].includes(capability.support) ||
      !Array.isArray(capability.methods) ||
      methods.some(
        (method) =>
          typeof method.name !== 'string' ||
          method.name.length === 0 ||
          method.name.length > 160 ||
          !Number.isSafeInteger(method.revision) ||
          method.revision <= 0 ||
          !['read', 'stream', 'operation'].includes(method.safety),
      ) ||
      new Set(methods.map((method) => method.name)).size !== methods.length
    ) {
      throw new ProtocolAdapterError('protocol_incompatible');
    }
    ids.add(capability.id);
    return Object.freeze({
      id: capability.id,
      revision: capability.revision,
      support: capability.support,
      methods: Object.freeze(methods.map((method) => Object.freeze({ ...method }))),
    });
  });
  return Object.freeze({
    protocolVersion: value.protocolVersion,
    connectionId: value.connectionId,
    connectionEpoch: value.connectionEpoch,
    capabilitySetDigest: value.capabilitySetDigest,
    ...(isOpaqueUserScope(value.userScope) ? { userScope: value.userScope } : {}),
    gatewayVersion: value.gatewayVersion,
    features: Object.freeze([...value.features]),
    capabilities: Object.freeze(capabilities),
  });
}

function findSupportedMethod(
  capabilities: readonly ProtocolCapabilityView[],
  method: string,
): ProtocolMethodView | undefined {
  for (const capability of capabilities) {
    if (capability.support !== 'supported') continue;
    const descriptor = capability.methods.find((candidate) => candidate.name === method);
    if (descriptor) return descriptor;
  }
  return undefined;
}

function fatalProtocolError(error: ProtocolAdapterError): ProtocolAdapterError {
  return error.code === 'authorization_revoked' || error.code === 'protocol_auth_rejected'
    ? error
    : new ProtocolAdapterError('protocol_failed', {
        protocolCode: error.protocolCode ?? 'fatal_protocol_failure',
        safeToRetrySameOperation: false,
      });
}

function assertOperationId(value: string | undefined): string {
  if (
    typeof value !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      value,
    )
  ) {
    throw new GatewaySourceError({
      code: 'invalid-params',
      safeToRetrySameOperation: true,
      protocolCode: 'operation_id_required',
    });
  }
  return value;
}

function adaptGatewayStreamSubscription(
  subscription: MobileProtocolSubscription,
): GatewayStreamSubscription {
  return Object.freeze({
    subscriptionId: subscription.subscriptionId,
    topic: subscription.topic,
    mode: subscription.mode,
    initialCursor: subscription.initialCursor,
    get closed() {
      return subscription.closed;
    },
    ack: (cursor: GatewayStreamCursor) => subscription.ack(cursor),
    close: () => subscription.close(),
  });
}

function withControllerTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  scheduler: ConnectionScheduler,
  onTimeout: () => Error,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = scheduler.schedule(() => {
      if (settled) return;
      settled = true;
      reject(onTimeout());
    }, timeoutMs);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        scheduler.cancel(timer);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        scheduler.cancel(timer);
        reject(error);
      },
    );
  });
}

function closeChannelWithTimeout(
  channel: GatewayRouteChannel,
  code: number,
  reason: string,
  timeoutMs: number,
  scheduler: ConnectionScheduler,
): Promise<void> {
  return withControllerTimeout(
    channel.close(code, reason),
    timeoutMs,
    scheduler,
    () => new Error('ssh_tunnel_close_failed'),
  );
}

function connectionFailureEvent(code: ConnectionFailureCode, at: number): ConnectionEvent {
  return {
    type: 'failed',
    failure: Object.freeze({ code, retryable: false, at }),
    at,
  };
}

export async function readAutomaticConnectionBlock(
  reader?: () => AutomaticConnectionBlock | null | Promise<AutomaticConnectionBlock | null>,
): Promise<AutomaticConnectionBlock | null> {
  try {
    return (await reader?.()) ?? null;
  } catch {
    return 'recovery_unavailable';
  }
}

function credentialRefreshDelay(
  status: RelayCredentialStatus,
  nowMs: number,
  overrideDelayMs?: number,
): number | null {
  if (status.state !== 'valid' && status.state !== 'recovery') return null;
  const remaining = status.expiresAt - nowMs;
  if (remaining <= 0) return null;
  return overrideDelayMs ?? Math.max(1_000, remaining - CREDENTIAL_REFRESH_LEAD_MS);
}

interface RelayCredentialRefreshInput {
  readonly security: Pick<
    NativeSecurityAdapter,
    'applyRelayCredentialRefresh' | 'getRelayCredentialStatus'
  >;
  readonly gatewayId: string;
  readonly deviceId: string;
  readonly randomBytes: (length: number) => Uint8Array;
  readonly protocol: MobileProtocolClient;
  readonly routeId: string;
  readonly status: RelayCredentialStatus;
}

async function performRelayCredentialRefresh(
  input: RelayCredentialRefreshInput,
): Promise<RelayCredentialStatus> {
  const { security, gatewayId, deviceId, randomBytes, protocol, routeId, status } = input;
  if (status.state === 'missing' || status.state === 'pending') return status;
  const operationId = uuidFromRandomBytes(randomBytes(16));
  const receipt = await protocol.request(
    'relay.credential.refresh',
    { routeId, knownEpoch: status.epoch },
    { operationId },
  );
  if (
    !isRecord(receipt) ||
    !['accepted', 'completed'].includes(String(receipt.state)) ||
    !isRecord(receipt.resultRef) ||
    receipt.resultRef.kind !== 'mobile-relay-credential-refresh' ||
    receipt.resultRef.id !== operationId
  ) {
    throw new ProtocolAdapterError('protocol_failed');
  }
  const fetched = await protocol.request('relay.credential.get', { routeId, operationId });
  if (
    !isRecord(fetched) ||
    !isRecord(fetched.descriptor) ||
    fetched.descriptor.v !== 1 ||
    fetched.descriptor.type !== 'mobile-relay-credential-refresh' ||
    fetched.descriptor.gatewayId !== gatewayId ||
    fetched.descriptor.routeId !== routeId ||
    fetched.descriptor.deviceId !== deviceId ||
    fetched.descriptor.operationId !== operationId ||
    typeof fetched.signature !== 'string' ||
    !/^[A-Za-z0-9_-]{86}$/.test(fetched.signature)
  ) {
    throw new ProtocolAdapterError('protocol_failed');
  }
  await security.applyRelayCredentialRefresh({
    routeId,
    deviceId,
    decision: fetched.descriptor,
    signature: fetched.signature,
  });
  const updated = await security.getRelayCredentialStatus({ routeId, deviceId });
  if (updated.state !== 'valid' && updated.state !== 'recovery') {
    throw new NativeSecurityError('relay_credential_unavailable');
  }
  return updated;
}

export {
  AttemptCancelled,
  AttemptTimeout,
  ConnectionControllerDependencies,
  CREDENTIAL_REFRESH_LEAD_MS,
  CREDENTIAL_REFRESH_RETRY_MS,
  adaptGatewayStreamSubscription,
  assertOperationId,
  classifyConnectionFailure,
  connectionFailureEvent,
  credentialRefreshDelay,
  defaultRandomBytes,
  fatalProtocolError,
  findSupportedMethod,
  isRecord,
  performRelayCredentialRefresh,
  uuidFromRandomBytes,
  validateProtocolReady,
  withControllerTimeout,
  closeChannelWithTimeout,
};
