import {
  hexDigestToBytes,
  NativeSecurityError,
  type GatewayIdentity,
} from '../../security/contracts';
import {
  ProtocolAdapterError,
  type MobileProtocolStreamCursor,
  type MobileProtocolStreamEvent,
} from '../../transport/e2eeContracts';
import { RelayTransportError } from '../../transport/relay/relayTransport';
import type { PairingFlowErrorCode } from './pairingCoordinator';
import { isReadyState } from './types';
import type {
  ApprovedGatewayRecord,
  ConnectionFailure,
  ConnectionFailureCode,
  ConnectionPhase,
  ConnectionState,
  PairingSessionView,
  PairingUiStatus,
  ProtocolCapabilityView,
} from './types';

export type GatewaySourceGateway = Readonly<{
  id: string;
  displayName: string;
  keyFingerprint: string;
}>;

export type GatewaySourceMethodSafety = 'read' | 'stream' | 'operation';

export interface GatewaySourceMethod {
  readonly name: string;
  readonly revision: number;
  readonly safety: GatewaySourceMethodSafety;
}

export interface GatewaySourceCapability {
  readonly id: string;
  readonly revision: number;
  readonly support: 'supported' | 'unsupported' | 'unknown';
  readonly methods: readonly GatewaySourceMethod[];
}

export type GatewaySourceCacheScope =
  | Readonly<{ kind: 'do-not-persist'; readOnly: true }>
  | Readonly<{
      kind: 'trusted-read-only';
      gatewayId: string;
      deviceId: string;
      connectionEpoch: string;
      readOnly: true;
    }>;

export type GatewaySourceErrorCode =
  | 'transport-unavailable'
  | 'offline'
  | 'auth-rejected'
  | 'revoked'
  | 'incompatible'
  | 'unsupported-capability'
  | 'unsupported-method'
  | 'permission-denied'
  | 'not-ready'
  | 'invalid-params'
  | 'not-found'
  | 'conflict'
  | 'rate-limited'
  | 'busy'
  | 'deadline-exceeded'
  | 'slow-consumer'
  | 'resync-required'
  | 'cursor-expired'
  | 'operation-outcome-unknown'
  | 'internal'
  | 'unknown';

export interface GatewaySourceErrorDetails {
  readonly code: GatewaySourceErrorCode;
  readonly safeToRetrySameOperation?: boolean;
  readonly retryAfterMs?: number;
  readonly operationId?: string;
  readonly protocolCode?: string;
  readonly messageKey?: string;
}

export class GatewaySourceError extends Error {
  readonly code: GatewaySourceErrorCode;
  readonly safeToRetrySameOperation: boolean;
  readonly retryAfterMs?: number;
  readonly operationId?: string;
  readonly protocolCode?: string;
  readonly messageKey?: string;

  constructor(details: GatewaySourceErrorDetails) {
    super(details.code);
    this.name = 'GatewaySourceError';
    this.code = details.code;
    this.safeToRetrySameOperation = details.safeToRetrySameOperation ?? false;
    this.retryAfterMs = details.retryAfterMs;
    this.operationId = details.operationId;
    this.protocolCode = details.protocolCode;
    this.messageKey = details.messageKey;
  }
}

export interface GatewaySourceConnection {
  readonly gatewayId: string;
  readonly deviceId: string;
  readonly connectionId: string;
  readonly connectionEpoch: string;
  readonly capabilitySetDigest: string;
  readonly protocolVersion: 1;
  readonly gatewayVersion: string;
  readonly routeKind: 'relay' | 'ssh';
  readonly authenticatedAt: number;
}

export interface GatewayStreamCursor extends MobileProtocolStreamCursor {}

export type GatewayStreamResyncReason =
  | 'epoch_changed'
  | 'cursor_expired'
  | 'cursor_ahead'
  | 'buffer_overrun'
  | 'schema_changed'
  | 'server_reset';

export type GatewayStreamEvent = MobileProtocolStreamEvent;

export interface GatewayStreamOpenInput {
  readonly method: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly onEvent: (event: GatewayStreamEvent) => void | Promise<void>;
  readonly onInvalidated?: (error: GatewaySourceError) => void;
}

export interface GatewayStreamSubscription {
  readonly subscriptionId: string;
  readonly topic: string;
  readonly mode: 'snapshot_first' | 'replay_then_live';
  readonly initialCursor?: GatewayStreamCursor;
  readonly closed: boolean;
  ack(cursor: GatewayStreamCursor): Promise<void>;
  close(): Promise<void>;
}

export type GatewaySourceInvalidationReason =
  | 'disconnected'
  | 'switched'
  | 'offline'
  | 'transport-unavailable'
  | 'auth-rejected'
  | 'revoked'
  | 'incompatible'
  | 'replaced';

export interface GatewaySourceInvalidation {
  readonly reason: GatewaySourceInvalidationReason;
  readonly error: GatewaySourceError;
  readonly previousConnection: GatewaySourceConnection;
}

export type GatewaySourceNotReadyReason =
  | 'initializing'
  | 'no-gateway'
  | 'pairing-pending'
  | 'pairing-refused'
  | 'pairing-expired'
  | 'connecting'
  | 'authenticating'
  | 'reconnecting'
  | 'offline'
  | 'auth-rejected'
  | 'revoked'
  | 'incompatible'
  | 'suspended'
  | 'metadata-unavailable';

export interface GatewaySourceCommon {
  readonly instanceMarker: string;
  readonly gateway: GatewaySourceGateway | null;
  readonly deviceId: string | null;
  readonly capabilities: readonly GatewaySourceCapability[];
  readonly cacheScope: GatewaySourceCacheScope;
  subscribeInvalidation(
    listener: (event: GatewaySourceInvalidation) => void,
  ): () => void;
}

export interface GatewaySourceDemo extends GatewaySourceCommon {
  readonly mode: 'demo';
  readonly gateway: null;
  readonly deviceId: null;
  readonly cacheScope: Readonly<{ kind: 'do-not-persist'; readOnly: true }>;
}

export interface GatewaySourceRealNotReady extends GatewaySourceCommon {
  readonly mode: 'real-not-ready';
  readonly reason: GatewaySourceNotReadyReason;
  readonly error: GatewaySourceError | null;
  readonly cacheScope: Readonly<{ kind: 'do-not-persist'; readOnly: true }>;
}

export interface GatewaySourceRealReady extends GatewaySourceCommon {
  readonly mode: 'real-ready';
  readonly gateway: GatewaySourceGateway;
  readonly deviceId: string;
  readonly connection: GatewaySourceConnection;
  readonly capabilities: readonly GatewaySourceCapability[];
  readonly cacheScope: Readonly<{
    kind: 'trusted-read-only';
    gatewayId: string;
    deviceId: string;
    connectionEpoch: string;
    readOnly: true;
  }>;
  request(
    method: string,
    params: Readonly<Record<string, unknown>>,
    options?: { readonly operationId?: string },
  ): Promise<unknown>;
  openStream(input: GatewayStreamOpenInput): Promise<GatewayStreamSubscription>;
}

export type GatewaySource =
  | GatewaySourceDemo
  | GatewaySourceRealNotReady
  | GatewaySourceRealReady;

export interface GatewaySourceProjectionInput {
  readonly recordsLoaded: boolean;
  readonly metadataStorageState: 'ready' | 'unavailable';
  readonly selectedRecord: ApprovedGatewayRecord | null;
  readonly connection: ConnectionState;
  readonly pairingStatus: PairingUiStatus;
  readonly pairingError: PairingFlowErrorCode | null;
  readonly pairingView: PairingSessionView | null;
  readonly pairingFailureView: PairingSessionView | null;
}

export interface GatewaySourceRequestOperations {
  request(
    method: string,
    params: Readonly<Record<string, unknown>>,
    options?: { readonly operationId?: string },
  ): Promise<unknown>;
  openStream(input: GatewayStreamOpenInput): Promise<GatewayStreamSubscription>;
}

export class GatewaySourceInvalidationHub {
  readonly #listeners = new Set<(event: GatewaySourceInvalidation) => void>();

  readonly subscribe = (
    listener: (event: GatewaySourceInvalidation) => void,
  ): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  emit(event: GatewaySourceInvalidation): void {
    for (const listener of [...this.#listeners]) {
      try {
        listener(event);
      } catch {
        // A consumer callback cannot break connection state propagation.
      }
    }
  }
}

export function redactedInstanceMarker(input: {
  readonly gatewayId?: string | null;
  readonly deviceId?: string | null;
  readonly connectionId?: string | null;
}): string {
  const parts: string[] = [];
  if (input.gatewayId) parts.push(`gw-${shortOpaqueTail(input.gatewayId)}`);
  if (input.deviceId) parts.push(`dev-${shortOpaqueTail(input.deviceId)}`);
  if (input.connectionId) parts.push(`conn-${shortOpaqueTail(input.connectionId)}`);
  return parts.length > 0 ? parts.join('/') : 'unpaired';
}

function shortOpaqueTail(value: string): string {
  const compact = value.replace(/[^A-Za-z0-9]/gu, '');
  return compact.length > 0 ? compact.slice(-8) : 'unknown';
}

const PROTOCOL_ERROR_MAP: Readonly<Record<string, GatewaySourceErrorCode>> = {
  authorization_revoked: 'revoked',
  forbidden: 'permission-denied',
  unauthenticated: 'auth-rejected',
  unauthorized: 'auth-rejected',
  unsupported_capability: 'unsupported-capability',
  invalid_params: 'invalid-params',
  not_found: 'not-found',
  conflict: 'conflict',
  rate_limited: 'rate-limited',
  busy: 'busy',
  deadline_exceeded: 'deadline-exceeded',
  slow_consumer: 'slow-consumer',
  resync_required: 'resync-required',
  cursor_expired: 'cursor-expired',
  operation_outcome_unknown: 'operation-outcome-unknown',
  transport_unavailable: 'transport-unavailable',
  internal_error: 'internal',
};

export function normalizeGatewaySourceError(error: unknown): GatewaySourceError {
  if (error instanceof GatewaySourceError) return error;
  if (error instanceof ProtocolAdapterError) {
    const protocolCode = error.protocolCode;
    const mapped = protocolCode ? PROTOCOL_ERROR_MAP[protocolCode] : undefined;
    const code: GatewaySourceErrorCode =
      mapped ??
      (error.code === 'protocol_incompatible'
        ? 'incompatible'
        : error.code === 'authorization_revoked'
          ? 'revoked'
          : error.code === 'protocol_auth_rejected'
            ? 'auth-rejected'
            : error.code === 'protocol_connection_lost'
              ? 'transport-unavailable'
              : 'unknown');
    return new GatewaySourceError({
      code,
      safeToRetrySameOperation:
        error.safeToRetrySameOperation ?? code === 'transport-unavailable',
      retryAfterMs: error.retryAfterMs,
      operationId: error.operationId,
      protocolCode,
      messageKey: error.messageKey,
    });
  }
  if (error instanceof RelayTransportError) {
    const code: GatewaySourceErrorCode =
      error.code === 'access_revoked'
        ? 'revoked'
        : error.code === 'join_rejected'
        ? 'auth-rejected'
        : error.code === 'counterpart_offline' || error.code === 'join_timeout'
          ? 'offline'
          : error.code === 'role_occupied'
            ? 'conflict'
            : error.code === 'slow_consumer'
              ? 'slow-consumer'
              : error.code === 'capacity_exceeded'
                ? 'rate-limited'
                : error.code === 'protocol_error'
                  ? 'internal'
                  : 'transport-unavailable';
    return new GatewaySourceError({
      code,
      safeToRetrySameOperation:
        ['offline', 'transport-unavailable', 'slow-consumer', 'rate-limited'].includes(code),
    });
  }
  if (error instanceof NativeSecurityError) {
    return new GatewaySourceError({
      code:
        error.code === 'gateway_verification_failed'
          ? 'auth-rejected'
          : 'transport-unavailable',
      safeToRetrySameOperation: false,
    });
  }
  if (
    typeof error === 'object' &&
    error !== null &&
    typeof (error as { code?: unknown }).code === 'string' &&
    (error as { code: string }).code.startsWith('ssh_')
  ) {
    const sshCode = (error as { code: string }).code;
    return new GatewaySourceError({
      code:
        sshCode === 'ssh_authorization_revoked' || sshCode === 'ssh_session_revoked'
          ? 'revoked'
          : sshCode === 'ssh_authorization_rejected'
            ? 'auth-rejected'
            : sshCode === 'ssh_native_connect_failed' ||
                sshCode === 'ssh_tunnel_close_failed'
              ? 'transport-unavailable'
              : 'incompatible',
      safeToRetrySameOperation: sshCode === 'ssh_native_connect_failed',
      protocolCode: sshCode,
    });
  }
  return new GatewaySourceError({ code: 'unknown', safeToRetrySameOperation: false });
}

export function normalizeConnectionFailure(
  failure: ConnectionFailure,
): GatewaySourceError {
  const code: GatewaySourceErrorCode =
    failure.code === 'device_revoked' || failure.code === 'authorization_revoked'
      ? 'revoked'
      : failure.code === 'protocol_auth_rejected' ||
          failure.code === 'gateway_fingerprint_mismatch' ||
          failure.code === 'e2ee_identity_mismatch' ||
          failure.code === 'identity_unavailable' ||
          failure.code === 'relay_join_rejected'
        ? 'auth-rejected'
        : failure.code === 'protocol_incompatible' ||
            failure.code === 'invalid_dependency'
          ? 'incompatible'
          : failure.code === 'transport_offline' ||
              failure.code === 'route_unavailable' ||
              failure.code === 'relay_counterpart_offline' ||
              failure.code === 'relay_route_not_found' ||
              failure.code === 'relay_heartbeat_timeout'
            ? 'offline'
            : failure.code === 'relay_slow_consumer'
              ? 'slow-consumer'
              : failure.code === 'relay_capacity_exceeded'
                ? 'rate-limited'
                : failure.code === 'relay_role_occupied'
                  ? 'conflict'
                  : failure.code === 'relay_control_unavailable'
                    ? 'transport-unavailable'
                    : failure.code === 'relay_protocol_error'
                      ? 'internal'
                      : 'unknown';
  return new GatewaySourceError({
    code,
    safeToRetrySameOperation: failure.retryable,
    protocolCode: failure.code,
  });
}

export function deriveGatewaySource(
  input: GatewaySourceProjectionInput,
  operations: GatewaySourceRequestOperations & {
    readonly invalidation?: GatewaySourceInvalidationHub;
  },
): GatewaySource {
  const invalidation = operations.invalidation ?? new GatewaySourceInvalidationHub();
  const capabilities = projectCapabilities(input.connection.capabilities);
  const gateway = selectGateway(input);
  const deviceId = selectDeviceId(input);
  const selectedRecord = input.selectedRecord;
  const ready = isRealReady(input, selectedRecord);

  if (ready && selectedRecord && gateway && deviceId) {
    const connection: GatewaySourceConnection = Object.freeze({
      gatewayId: gateway.id,
      deviceId,
      connectionId: input.connection.connectionId!,
      connectionEpoch: input.connection.connectionEpoch!,
      capabilitySetDigest: input.connection.capabilitySetDigest!,
      protocolVersion: 1,
      gatewayVersion: input.connection.gatewayVersion ?? '',
      routeKind: input.connection.route!.kind,
      authenticatedAt: input.connection.lastConnectedAt ?? 0,
    });
    return Object.freeze({
      mode: 'real-ready',
      gateway,
      deviceId,
      connection,
      capabilities,
      cacheScope: Object.freeze({
        kind: 'trusted-read-only',
        gatewayId: gateway.id,
        deviceId,
        connectionEpoch: connection.connectionEpoch,
        readOnly: true,
      }),
      instanceMarker: redactedInstanceMarker({
        gatewayId: gateway.id,
        deviceId,
        connectionId: connection.connectionId,
      }),
      subscribeInvalidation: invalidation.subscribe,
      request: async (
        method: string,
        params: Readonly<Record<string, unknown>>,
        options?: { readonly operationId?: string },
      ) => {
        assertSupportedMethod(capabilities, method, ['read', 'operation']);
        try {
          return await operations.request(method, params, options);
        } catch (error) {
          throw normalizeGatewaySourceError(error);
        }
      },
      openStream: async (streamInput: GatewayStreamOpenInput) => {
        assertSupportedMethod(capabilities, streamInput.method, ['stream']);
        try {
          return await operations.openStream(streamInput);
        } catch (error) {
          throw normalizeGatewaySourceError(error);
        }
      },
    });
  }

  if (isExplicitDemo(input)) {
    return Object.freeze({
      mode: 'demo',
      gateway: null,
      deviceId: null,
      capabilities,
      cacheScope: Object.freeze({ kind: 'do-not-persist', readOnly: true }),
      instanceMarker: 'demo',
      subscribeInvalidation: invalidation.subscribe,
    });
  }

  const reason = selectNotReadyReason(input, ready);
  const error = selectNotReadyError(input, reason);
  return Object.freeze({
    mode: 'real-not-ready',
    reason,
    error,
    gateway,
    deviceId,
    capabilities,
    cacheScope: Object.freeze({ kind: 'do-not-persist', readOnly: true }),
    instanceMarker: redactedInstanceMarker({
      gatewayId: gateway?.id,
      deviceId,
    }),
    subscribeInvalidation: invalidation.subscribe,
  });
}

function projectCapabilities(
  capabilities: readonly ProtocolCapabilityView[],
): readonly GatewaySourceCapability[] {
  return Object.freeze(
    capabilities.map((capability) =>
      Object.freeze({
        id: capability.id,
        revision: capability.revision,
        support: capability.support,
        methods: Object.freeze(
          capability.methods.map((method) => Object.freeze({ ...method })),
        ),
      }),
    ),
  );
}

function selectGateway(
  input: GatewaySourceProjectionInput,
): GatewaySourceGateway | null {
  const identity: GatewayIdentity | undefined =
    input.selectedRecord?.gateway ?? input.connection.gateway;
  if (identity) {
    return Object.freeze({
      id: identity.id,
      displayName: identity.displayName,
      keyFingerprint: identity.keyFingerprint,
    });
  }
  const pairing = input.pairingView ?? input.pairingFailureView;
  if (!pairing) return null;
  return Object.freeze({
    id: pairing.gatewayId,
    displayName: pairing.gatewayName,
    keyFingerprint: pairing.gatewayFingerprint,
  });
}

function selectDeviceId(input: GatewaySourceProjectionInput): string | null {
  return (
    input.selectedRecord?.deviceId ??
    input.connection.deviceId ??
    input.pairingView?.deviceId ??
    input.pairingFailureView?.deviceId ??
    null
  );
}

function isRealReady(
  input: GatewaySourceProjectionInput,
  selectedRecord: ApprovedGatewayRecord | null,
): boolean {
  const { connection } = input;
  if (!selectedRecord || !isReadyState(connection)) return false;
  return (
    connection.gateway?.id === selectedRecord.gateway.id &&
    connection.deviceId === selectedRecord.deviceId &&
    typeof connection.connectionId === 'string' &&
    connection.connectionId.length > 0 &&
    typeof connection.connectionEpoch === 'string' &&
    connection.connectionEpoch.length > 0 &&
    typeof connection.capabilitySetDigest === 'string' &&
    hexDigestMatches(connection.capabilitySetDigest) &&
    connection.protocolVersion === 1 &&
    connection.route !== undefined
  );
}

function hexDigestMatches(value: string): boolean {
  try {
    return hexDigestToBytes(value).byteLength === 32;
  } catch {
    return false;
  }
}

function isExplicitDemo(input: GatewaySourceProjectionInput): boolean {
  return (
    input.recordsLoaded &&
    input.metadataStorageState === 'ready' &&
    input.selectedRecord === null &&
    input.pairingStatus === 'idle' &&
    input.pairingError === null &&
    input.pairingView === null &&
    input.pairingFailureView === null &&
    !input.connection.hasApprovedGateway &&
    input.connection.phase === 'no-gateway'
  );
}

function selectNotReadyReason(
  input: GatewaySourceProjectionInput,
  ready: boolean,
): GatewaySourceNotReadyReason {
  if (!input.recordsLoaded) return 'initializing';
  if (input.metadataStorageState === 'unavailable') return 'metadata-unavailable';
  if (input.pairingStatus === 'pending' || input.pairingStatus === 'submitting') {
    return 'pairing-pending';
  }
  if (input.pairingStatus === 'error') {
    if (
      input.pairingError === 'pairing_revoked' ||
      input.connection.phase === 'revoked'
    ) {
      return 'revoked';
    }
    if (
      input.pairingError === 'pairing_expired' ||
      input.pairingError === 'bootstrap_expired'
    ) {
      return 'pairing-expired';
    }
    return 'pairing-refused';
  }
  if (!input.selectedRecord && !input.connection.hasApprovedGateway) {
    return 'no-gateway';
  }
  if (ready && input.connection.phase === 'ready') return 'incompatible';
  switch (input.connection.phase) {
    case 'ready':
      return 'incompatible';
    case 'connecting':
    case 'authenticating':
    case 'reconnecting':
    case 'offline':
    case 'auth-rejected':
    case 'revoked':
    case 'incompatible':
    case 'suspended':
      return input.connection.phase;
    case 'no-gateway':
    case 'unpaired':
      return 'no-gateway';
  }
}

function selectNotReadyError(
  input: GatewaySourceProjectionInput,
  reason: GatewaySourceNotReadyReason,
): GatewaySourceError | null {
  if (input.connection.failure) return normalizeConnectionFailure(input.connection.failure);
  if (reason === 'revoked') {
    return new GatewaySourceError({
      code: 'revoked',
      safeToRetrySameOperation: false,
      protocolCode: input.pairingError ?? undefined,
    });
  }
  if (reason === 'pairing-refused') {
    return new GatewaySourceError({
      code: 'permission-denied',
      safeToRetrySameOperation: false,
      protocolCode: input.pairingError ?? 'pairing_refused',
    });
  }
  if (reason === 'pairing-expired') {
    return new GatewaySourceError({
      code: 'not-ready',
      safeToRetrySameOperation: false,
      protocolCode: input.pairingError ?? 'pairing_expired',
    });
  }
  if (reason === 'incompatible') {
    return new GatewaySourceError({
      code: 'incompatible',
      safeToRetrySameOperation: false,
      protocolCode: 'connection_metadata_incomplete',
    });
  }
  if (reason === 'offline') {
    return new GatewaySourceError({
      code: 'offline',
      safeToRetrySameOperation: true,
    });
  }
  return null;
}

function assertSupportedMethod(
  capabilities: readonly GatewaySourceCapability[],
  method: string,
  allowedSafety: readonly GatewaySourceMethodSafety[],
): void {
  const descriptor = capabilities
    .filter((capability) => capability.support === 'supported')
    .flatMap((capability) => capability.methods)
    .find((candidate) => candidate.name === method);
  if (!descriptor) {
    throw new GatewaySourceError({
      code: 'unsupported-capability',
      safeToRetrySameOperation: false,
      protocolCode: 'unsupported_capability',
    });
  }
  if (!allowedSafety.includes(descriptor.safety)) {
    throw new GatewaySourceError({
      code: 'unsupported-method',
      safeToRetrySameOperation: false,
      protocolCode: `method_safety_${descriptor.safety}`,
    });
  }
}

export function isGatewaySourceReady(
  source: GatewaySource,
): source is GatewaySourceRealReady {
  return source.mode === 'real-ready';
}

export function offlinePartitionForGatewaySource(
  source: GatewaySource,
): Readonly<{ gatewayId: string; userId: string }> {
  if (source.cacheScope.kind === 'trusted-read-only') {
    return Object.freeze({
      gatewayId: source.cacheScope.gatewayId,
      userId: source.cacheScope.deviceId,
    });
  }
  return Object.freeze({
    gatewayId: 'do-not-persist',
    userId: 'do-not-persist',
  });
}
