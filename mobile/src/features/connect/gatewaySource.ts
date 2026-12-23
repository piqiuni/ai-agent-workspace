import {
  hexDigestToBytes,
  type GatewayIdentity,
} from '../../security/contracts';
import {
  isOpaqueUserScope,
  type MobileProtocolStreamCursor,
  type MobileProtocolStreamEvent,
} from '../../transport/e2eeContracts';
import type { PairingFlowErrorCode } from './pairingCoordinator';
import {
  GatewaySourceError,
  normalizeConnectionFailure,
  normalizeGatewaySourceError,
  type GatewaySourceErrorCode,
} from './gatewaySourceErrors';
import { isReadyState } from './types';
import type {
  ApprovedGatewayRecord,
  ConnectionPhase,
  ConnectionState,
  PairingSessionView,
  PairingUiStatus,
  ProtocolCapabilityView,
} from './types';

export {
  GatewaySourceError,
  normalizeConnectionFailure,
  normalizeGatewaySourceError,
} from './gatewaySourceErrors';
export type {
  GatewaySourceErrorCode,
  GatewaySourceErrorDetails,
} from './gatewaySourceErrors';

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

export type GatewaySourceDoNotPersistScope = Readonly<{
  kind: 'do-not-persist';
  readOnly: true;
}>;

export interface GatewaySourceTrustedCacheScope {
  readonly kind: 'trusted-read-only';
  readonly gatewayId: string;
  readonly deviceId: string;
  readonly connectionEpoch: string;
  readonly userScope: string;
  readonly readOnly: true;
}

export type GatewaySourceCacheScope =
  | GatewaySourceDoNotPersistScope
  | GatewaySourceTrustedCacheScope;

export interface GatewaySourceConnection {
  readonly gatewayId: string;
  readonly deviceId: string;
  readonly connectionId: string;
  readonly connectionEpoch: string;
  readonly capabilitySetDigest: string;
  readonly userScope?: string;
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
  readonly cacheScope: GatewaySourceDoNotPersistScope;
}

export interface GatewaySourceRealNotReady extends GatewaySourceCommon {
  readonly mode: 'real-not-ready';
  readonly reason: GatewaySourceNotReadyReason;
  readonly error: GatewaySourceError | null;
  readonly cacheScope: GatewaySourceCacheScope;
}

export interface GatewaySourceRealReady extends GatewaySourceCommon {
  readonly mode: 'real-ready';
  readonly gateway: GatewaySourceGateway;
  readonly deviceId: string;
  readonly connection: GatewaySourceConnection;
  readonly capabilities: readonly GatewaySourceCapability[];
  readonly cacheScope: GatewaySourceCacheScope;
  request(
    method: string,
    params: Readonly<Record<string, unknown>>,
    options?: { readonly operationId?: string },
  ): Promise<unknown>;
  sendBinary?(payload: Uint8Array): Promise<void>;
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
  readonly demoSelected: boolean;
  readonly retainedCacheScope?: GatewaySourceTrustedCacheScope | null;
}

export interface GatewaySourceRequestOperations {
  request(
    method: string,
    params: Readonly<Record<string, unknown>>,
    options?: { readonly operationId?: string },
  ): Promise<unknown>;
  readonly sendBinary?: (payload: Uint8Array) => Promise<void>;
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
    const userScope = isOpaqueUserScope(input.connection.userScope)
      ? input.connection.userScope
      : undefined;
    const connection: GatewaySourceConnection = Object.freeze({
      gatewayId: gateway.id,
      deviceId,
      connectionId: input.connection.connectionId!,
      connectionEpoch: input.connection.connectionEpoch!,
      capabilitySetDigest: input.connection.capabilitySetDigest!,
      ...(userScope === undefined ? {} : { userScope }),
      protocolVersion: 1,
      gatewayVersion: input.connection.gatewayVersion ?? '',
      routeKind: input.connection.route!.kind,
      authenticatedAt: input.connection.lastConnectedAt ?? 0,
    });
    const cacheScope: GatewaySourceCacheScope =
      userScope === undefined
        ? Object.freeze({ kind: 'do-not-persist', readOnly: true })
        : Object.freeze({
            kind: 'trusted-read-only',
            gatewayId: gateway.id,
            deviceId,
            connectionEpoch: connection.connectionEpoch,
            userScope,
            readOnly: true,
          });
    return Object.freeze({
      mode: 'real-ready',
      gateway,
      deviceId,
      connection,
      capabilities,
      cacheScope,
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
        const descriptor = assertSupportedMethod(capabilities, method, ['read', 'operation']);
        const operationId =
          descriptor.safety === 'operation'
            ? assertOperationId(options?.operationId)
            : options?.operationId;
        try {
          return await operations.request(
            method,
            params,
            operationId === undefined ? undefined : { ...options, operationId },
          );
        } catch (error) {
          if (descriptor.safety === 'operation') {
            throw normalizeOperationRequestError(error, operationId!);
          }
          throw normalizeGatewaySourceError(error);
        }
      },
      ...(operations.sendBinary
        ? {
            sendBinary: async (payload: Uint8Array) => {
              assertSupportedMethod(
                capabilities,
                'attachments.upload.begin',
                ['operation'],
              );
              try {
                await operations.sendBinary!(payload);
              } catch (error) {
                throw normalizeGatewaySourceError(error);
              }
            },
          }
        : {}),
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
  const retainedCacheScope = retainedCacheScopeFor(input, reason, gateway, deviceId);
  return Object.freeze({
    mode: 'real-not-ready',
    reason,
    error,
    gateway,
    deviceId,
    capabilities,
    cacheScope:
      retainedCacheScope ?? Object.freeze({ kind: 'do-not-persist', readOnly: true }),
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
    input.demoSelected === true &&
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
): GatewaySourceMethod {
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
  return descriptor;
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function assertOperationId(value: string | undefined): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new GatewaySourceError({
      code: 'invalid-params',
      safeToRetrySameOperation: true,
      protocolCode: 'operation_id_required',
    });
  }
  return value;
}

const DETERMINISTIC_OPERATION_ERRORS: ReadonlySet<GatewaySourceErrorCode> = new Set([
  'auth-rejected',
  'incompatible',
  'invalid-params',
  'not-found',
  'not-ready',
  'permission-denied',
  'revoked',
  'unsupported-capability',
  'unsupported-method',
  'conflict',
  'rate-limited',
  'busy',
]);

function normalizeOperationRequestError(
  error: unknown,
  operationId: string,
): GatewaySourceError {
  const normalized = normalizeGatewaySourceError(error);
  if (DETERMINISTIC_OPERATION_ERRORS.has(normalized.code)) {
    return new GatewaySourceError({
      code: normalized.code,
      safeToRetrySameOperation: normalized.safeToRetrySameOperation,
      retryAfterMs: normalized.retryAfterMs,
      operationId: normalized.operationId ?? operationId,
      protocolCode: normalized.protocolCode,
      messageKey: normalized.messageKey,
    });
  }
  return new GatewaySourceError({
    code: 'operation-outcome-unknown',
    safeToRetrySameOperation: false,
    operationId,
    protocolCode: normalized.protocolCode ?? normalized.code,
    messageKey: normalized.messageKey,
  });
}

function retainedCacheScopeFor(
  input: GatewaySourceProjectionInput,
  reason: GatewaySourceNotReadyReason,
  gateway: GatewaySourceGateway | null,
  deviceId: string | null,
): GatewaySourceTrustedCacheScope | null {
  const retained = input.retainedCacheScope;
  if (
    !retained ||
    retained.kind !== 'trusted-read-only' ||
    !gateway ||
    !deviceId ||
    retained.gatewayId !== gateway.id ||
    retained.deviceId !== deviceId ||
    !['connecting', 'authenticating', 'reconnecting', 'offline', 'suspended'].includes(reason)
  ) {
    return null;
  }
  if (
    input.connection.userScope !== undefined &&
    input.connection.userScope !== retained.userScope
  ) {
    return null;
  }
  return Object.freeze({ ...retained });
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
      userId: source.cacheScope.userScope,
    });
  }
  const nonce = doNotPersistSourceNonce(source);
  const gatewayContext = [
    source.mode,
    source.gateway?.id ?? '',
    source.instanceMarker,
    String(nonce),
  ].join('\u0000');
  const identityContext = [
    gatewayContext,
    source.deviceId ?? '',
  ].join('\u0000');
  return Object.freeze({
    gatewayId: `do-not-persist-${trustScopeDigest(gatewayContext)}`,
    userId: `do-not-persist-${trustScopeDigest(identityContext)}`,
  });
}

const doNotPersistSourceNonces = new WeakMap<GatewaySource, number>();
let nextDoNotPersistSourceNonce = 0;

function doNotPersistSourceNonce(source: GatewaySource): number {
  const existing = doNotPersistSourceNonces.get(source);
  if (existing !== undefined) return existing;
  nextDoNotPersistSourceNonce += 1;
  doNotPersistSourceNonces.set(source, nextDoNotPersistSourceNonce);
  return nextDoNotPersistSourceNonce;
}

function trustScopeDigest(value: string): string {
  let left = 0x811c9dc5;
  let right = 0x9e3779b9;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    left = Math.imul(left ^ code, 0x01000193) >>> 0;
    right = Math.imul(right ^ (code + index), 0x85ebca6b) >>> 0;
  }
  return `${left.toString(16).padStart(8, '0')}${right.toString(16).padStart(8, '0')}`;
}
