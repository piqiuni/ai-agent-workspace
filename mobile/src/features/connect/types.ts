import type {
  GatewayIdentity,
  MobileDeviceIdentityView,
  MobileGrant,
  MobileKeyProtection,
  MobilePairingBootstrap,
  MobileRouteDescriptor,
  PairingEnrollmentReceipt,
} from '../../security/contracts';
import type { SshAuthorizedKeyInstallRequest } from '../../transport/ssh/routeCredentials';

export type ConnectionPhase =
  | 'no-gateway'
  | 'unpaired'
  | 'connecting'
  | 'authenticating'
  | 'ready'
  | 'reconnecting'
  | 'offline'
  | 'auth-rejected'
  | 'revoked'
  | 'incompatible'
  | 'suspended';

export type ConnectionStage =
  | 'idle'
  | 'checking-identity'
  | 'dialing-relay'
  | 'e2ee-handshake'
  | 'protocol-handshake'
  | 'ready'
  | 'reconnect-wait'
  | 'closed';

export type PairingUiStatus = 'idle' | 'submitting' | 'pending' | 'approved' | 'error';

export interface ApprovedGatewayRecord {
  readonly schemaVersion: 'sovrel-mobile-gateway-v1';
  readonly recordId: string;
  readonly gateway: GatewayIdentity;
  readonly deviceId: string;
  readonly deviceKeyFingerprint: string;
  readonly deviceKeyEpoch: number;
  readonly hardwareBacked: boolean;
  readonly biometricRequired: boolean;
  readonly keyProtection: MobileKeyProtection;
  readonly routes: readonly MobileRouteDescriptor[];
  readonly grants: readonly MobileGrant[];
  readonly grantRevision: number;
  readonly bootstrapDigest: string;
  readonly capabilitySetDigest: string;
  readonly approvedAt: number;
  readonly lastConnectedAt?: number;
}

export interface PairingSession {
  readonly bootstrap: MobilePairingBootstrap;
  readonly identity: MobileDeviceIdentityView;
  readonly receipt: PairingEnrollmentReceipt;
  readonly requestedGrants: readonly MobileGrant[];
  readonly preparedSshRoutes?: readonly SshAuthorizedKeyInstallRequest[];
}

export interface PairingSessionView {
  readonly gatewayId: string;
  readonly gatewayName: string;
  readonly gatewayFingerprint: string;
  readonly deviceId: string;
  readonly requestId: string;
  readonly expiresAt: number;
  readonly routes: readonly MobileRouteDescriptor[];
  readonly requestedGrants: readonly MobileGrant[];
  readonly hardwareBacked: boolean;
  readonly biometricRequired: boolean;
  readonly keyProtection: MobileKeyProtection;
}

export type PairingProbeOutcome =
  | { readonly status: 'pending'; readonly session: PairingSession }
  | { readonly status: 'approved'; readonly record: ApprovedGatewayRecord };

export interface ProtocolMethodView {
  readonly name: string;
  readonly revision: number;
  readonly safety: 'read' | 'stream' | 'operation';
}

export interface ProtocolCapabilityView {
  readonly id: string;
  readonly revision: number;
  readonly support: 'supported' | 'unsupported' | 'unknown';
  readonly methods: readonly ProtocolMethodView[];
}

export interface GatewayProtocolReady {
  readonly protocolVersion: number;
  readonly connectionId: string;
  readonly connectionEpoch: string;
  readonly capabilitySetDigest: string;
  readonly userScope?: string;
  readonly gatewayVersion: string;
  readonly features: readonly string[];
  readonly capabilities: readonly ProtocolCapabilityView[];
}

export type AutomaticConnectionBlock =
  | 'write_outcome_unknown'
  | 'recovery_unavailable';

export type ConnectionFailureCode =
  | 'invalid_dependency'
  | 'native_security_unavailable'
  | 'identity_unavailable'
  | 'gateway_fingerprint_mismatch'
  | 'route_unavailable'
  | 'relay_join_rejected'
  | 'relay_route_not_found'
  | 'relay_role_occupied'
  | 'relay_counterpart_offline'
  | 'relay_slow_consumer'
  | 'relay_heartbeat_timeout'
  | 'relay_capacity_exceeded'
  | 'relay_control_unavailable'
  | 'relay_protocol_error'
  | 'transport_offline'
  | 'e2ee_handshake_failed'
  | 'e2ee_identity_mismatch'
  | 'protocol_incompatible'
  | 'protocol_auth_rejected'
  | 'device_revoked'
  | 'authorization_revoked'
  | 'ssh_tunnel_close_failed'
  | AutomaticConnectionBlock
  | 'unknown';

export interface ConnectionFailure {
  readonly code: ConnectionFailureCode;
  readonly retryable: boolean;
  readonly at: number;
}

export interface ConnectionDiagnostic {
  readonly at: number;
  readonly code: string;
  readonly stage: ConnectionStage;
  readonly routeKind?: MobileRouteDescriptor['kind'];
  readonly retryable: boolean;
}

export interface ConnectionState {
  readonly phase: ConnectionPhase;
  readonly stage: ConnectionStage;
  readonly hasApprovedGateway: boolean;
  readonly gateway?: GatewayIdentity;
  readonly deviceId?: string;
  readonly grantRevision?: number;
  readonly route?: MobileRouteDescriptor;
  readonly authenticated: boolean;
  readonly deviceStatus: 'active' | 'revoked' | 'unknown';
  readonly grants: readonly MobileGrant[];
  readonly capabilities: readonly ProtocolCapabilityView[];
  readonly protocolVersion?: number;
  readonly gatewayVersion?: string;
  readonly connectionId?: string;
  readonly connectionEpoch?: string;
  readonly capabilitySetDigest?: string;
  readonly userScope?: string;
  readonly lastConnectedAt?: number;
  readonly reconnectAttempt: number;
  readonly nextReconnectAt?: number;
  readonly failure?: ConnectionFailure;
  readonly diagnostics: readonly ConnectionDiagnostic[];
}

export interface ConnectionScheduler {
  schedule(handler: () => void, delayMs: number): unknown;
  cancel(handle: unknown): void;
}

export const systemConnectionScheduler: ConnectionScheduler = {
  schedule(handler, delayMs) {
    return setTimeout(handler, delayMs);
  },
  cancel(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

export interface ReconnectPolicy {
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
}

export const DEFAULT_RECONNECT_POLICY: ReconnectPolicy = Object.freeze({
  maxAttempts: 3,
  baseDelayMs: 700,
  maxDelayMs: 10_000,
});

export function reconnectDelayMs(policy: ReconnectPolicy, attempt: number): number {
  const exponent = Math.max(0, Math.min(30, attempt - 1));
  return Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** exponent);
}

export function isReadyState(state: ConnectionState): boolean {
  return state.phase === 'ready' && state.authenticated && state.deviceStatus === 'active';
}

export function canStartConnection(state: ConnectionState): boolean {
  return state.hasApprovedGateway &&
    !['connecting', 'authenticating', 'reconnecting', 'ready', 'suspended'].includes(state.phase);
}

export function publicPairingView(session: PairingSession): PairingSessionView {
  return Object.freeze({
    gatewayId: session.bootstrap.gateway.id,
    gatewayName: session.bootstrap.gateway.displayName,
    gatewayFingerprint: session.bootstrap.gateway.keyFingerprint,
    deviceId: session.identity.deviceId,
    requestId: session.receipt.requestId,
    expiresAt: session.bootstrap.expiresAt,
    routes: session.bootstrap.routes,
    requestedGrants: session.requestedGrants,
    hardwareBacked: session.identity.hardwareBacked,
    biometricRequired: session.identity.biometricRequired,
    keyProtection: session.identity.keyProtection,
  });
}
