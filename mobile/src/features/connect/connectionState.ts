import type {
  ConnectionDiagnostic,
  ConnectionFailure,
  ConnectionFailureCode,
  ConnectionState,
  GatewayProtocolReady,
} from './types';

export const MAX_CONNECTION_DIAGNOSTICS = 16;

export type ConnectionEvent =
  | {
      readonly type: 'gateway_selected';
      readonly gateway: NonNullable<ConnectionState['gateway']>;
      readonly deviceId?: string;
      readonly grantRevision?: number;
      readonly grants: ConnectionState['grants'];
      readonly route?: ConnectionState['route'];
      readonly at: number;
    }
  | {
      readonly type: 'connect_started';
      readonly route: NonNullable<ConnectionState['route']>;
      readonly attempt: number;
      readonly at: number;
    }
  | { readonly type: 'gateway_verified'; readonly at: number }
  | { readonly type: 'transport_joined'; readonly at: number }
  | { readonly type: 'e2ee_established'; readonly at: number }
  | {
      readonly type: 'protocol_ready';
      readonly info: GatewayProtocolReady;
      readonly at: number;
    }
  | {
      readonly type: 'failed';
      readonly failure: ConnectionFailure;
      readonly retryAt?: number;
      readonly at: number;
    }
  | { readonly type: 'disconnected'; readonly mode: 'manual' | 'suspended'; readonly at: number }
  | {
      readonly type: 'revoked';
      readonly failureCode?: 'authorization_revoked' | 'device_revoked';
      readonly at: number;
    }
  | { readonly type: 'reset'; readonly at: number };

export const initialConnectionState: ConnectionState = Object.freeze({
  phase: 'no-gateway',
  stage: 'idle',
  hasApprovedGateway: false,
  authenticated: false,
  deviceStatus: 'unknown',
  grants: Object.freeze([]),
  capabilities: Object.freeze([]),
  reconnectAttempt: 0,
  diagnostics: Object.freeze([]),
});

const AUTH_REJECTED_CODES: ReadonlySet<ConnectionFailureCode> = new Set([
  'gateway_fingerprint_mismatch',
  'relay_join_rejected',
  'e2ee_handshake_failed',
  'e2ee_identity_mismatch',
  'protocol_auth_rejected',
]);

const INCOMPATIBLE_CODES: ReadonlySet<ConnectionFailureCode> = new Set([
  'protocol_incompatible',
  'invalid_dependency',
]);

function appendDiagnostic(
  current: readonly ConnectionDiagnostic[],
  entry: ConnectionDiagnostic,
): readonly ConnectionDiagnostic[] {
  return Object.freeze(
    [...current, entry].slice(-MAX_CONNECTION_DIAGNOSTICS),
  );
}

function diagnostic(
  at: number,
  code: string,
  stage: ConnectionState['stage'],
  routeKind?: 'relay' | 'ssh',
  retryable = false,
): ConnectionDiagnostic {
  return Object.freeze({ at, code, stage, routeKind, retryable });
}

export function reduceConnectionState(
  state: ConnectionState,
  event: ConnectionEvent,
): ConnectionState {
  switch (event.type) {
    case 'gateway_selected':
      return Object.freeze({
        ...initialConnectionState,
        phase: 'offline',
        stage: 'idle',
        hasApprovedGateway: true,
        gateway: event.gateway,
        deviceId: event.deviceId,
        grantRevision: event.grantRevision,
        route: event.route,
        deviceStatus: 'active',
        grants: Object.freeze([...event.grants]),
        diagnostics: appendDiagnostic(
          state.diagnostics,
          diagnostic(event.at, 'gateway_selected', 'idle', event.route?.kind),
        ),
      });

    case 'connect_started': {
      if (!state.hasApprovedGateway) return state;
      if (state.phase === 'revoked') return state;
      if (
        state.phase === 'connecting' ||
        state.phase === 'authenticating' ||
        state.phase === 'ready'
      ) {
        return state;
      }
      return Object.freeze({
        ...state,
        phase: 'connecting',
        stage: 'checking-identity',
        route: event.route,
        authenticated: false,
        connectionId: undefined,
        connectionEpoch: undefined,
        deviceStatus: 'active',
        reconnectAttempt: Math.max(0, event.attempt),
        nextReconnectAt: undefined,
        failure: undefined,
        diagnostics: appendDiagnostic(
          state.diagnostics,
          diagnostic(event.at, 'connect_started', 'checking-identity', event.route.kind),
        ),
      });
    }

    case 'gateway_verified':
      if (state.phase !== 'connecting' || state.stage !== 'checking-identity') return state;
      return Object.freeze({
        ...state,
        stage: 'dialing-relay',
        diagnostics: appendDiagnostic(
          state.diagnostics,
          diagnostic(event.at, 'gateway_verified', 'dialing-relay', state.route?.kind),
        ),
      });

    case 'transport_joined':
      if (state.phase !== 'connecting' || state.stage !== 'dialing-relay') return state;
      return Object.freeze({
        ...state,
        phase: 'authenticating',
        stage: 'e2ee-handshake',
        authenticated: false,
        diagnostics: appendDiagnostic(
          state.diagnostics,
          diagnostic(event.at, 'relay_joined', 'e2ee-handshake', state.route?.kind),
        ),
      });

    case 'e2ee_established':
      if (state.phase !== 'authenticating' || state.stage !== 'e2ee-handshake') return state;
      return Object.freeze({
        ...state,
        stage: 'protocol-handshake',
        diagnostics: appendDiagnostic(
          state.diagnostics,
          diagnostic(event.at, 'e2ee_established', 'protocol-handshake', state.route?.kind),
        ),
      });

    case 'protocol_ready':
      if (state.phase !== 'authenticating' || state.stage !== 'protocol-handshake') return state;
      return Object.freeze({
        ...state,
        phase: 'ready',
        stage: 'ready',
        authenticated: true,
        deviceStatus: 'active',
        connectionId: event.info.connectionId,
        connectionEpoch: event.info.connectionEpoch,
        capabilitySetDigest: event.info.capabilitySetDigest,
        userScope: event.info.userScope,
        capabilities: Object.freeze(
          event.info.capabilities.map((capability) =>
            Object.freeze({
              ...capability,
              methods: Object.freeze(capability.methods.map((method) => Object.freeze({ ...method }))),
            }),
          ),
        ),
        protocolVersion: event.info.protocolVersion,
        gatewayVersion: event.info.gatewayVersion,
        lastConnectedAt: event.at,
        reconnectAttempt: 0,
        nextReconnectAt: undefined,
        failure: undefined,
        diagnostics: appendDiagnostic(
          state.diagnostics,
          diagnostic(event.at, 'protocol_ready', 'ready', state.route?.kind),
        ),
      });

    case 'failed': {
      const terminal = terminalPhaseFor(event.failure.code);
      const reconnectable = !terminal && event.failure.retryable && event.retryAt !== undefined;
      return Object.freeze({
        ...state,
        phase: terminal ?? (reconnectable ? 'reconnecting' : 'offline'),
        stage: reconnectable ? 'reconnect-wait' : 'closed',
        authenticated: false,
        connectionId: undefined,
        connectionEpoch: undefined,
        userScope: terminal ? undefined : state.userScope,
        deviceStatus:
          event.failure.code === 'device_revoked' ||
          event.failure.code === 'authorization_revoked'
            ? 'revoked'
            : state.deviceStatus,
        failure: Object.freeze({ ...event.failure }),
        nextReconnectAt: reconnectable ? event.retryAt : undefined,
        diagnostics: appendDiagnostic(
          state.diagnostics,
          diagnostic(
            event.at,
            event.failure.code,
            reconnectable ? 'reconnect-wait' : 'closed',
            state.route?.kind,
            reconnectable,
          ),
        ),
      });
    }

    case 'disconnected':
      if (event.mode === 'suspended') {
        return Object.freeze({
          ...state,
          phase: 'suspended',
          stage: 'closed',
          authenticated: false,
          connectionId: undefined,
          connectionEpoch: undefined,
          nextReconnectAt: undefined,
          diagnostics: appendDiagnostic(
            state.diagnostics,
            diagnostic(event.at, 'app_suspended', 'closed', state.route?.kind),
          ),
        });
      }
      return Object.freeze({
        ...state,
        phase: state.hasApprovedGateway ? 'offline' : 'no-gateway',
        stage: 'idle',
        authenticated: false,
        connectionId: undefined,
        connectionEpoch: undefined,
        nextReconnectAt: undefined,
        reconnectAttempt: 0,
        failure: undefined,
        diagnostics: appendDiagnostic(
          state.diagnostics,
          diagnostic(event.at, 'manual_disconnect', 'idle', state.route?.kind),
        ),
      });

    case 'revoked':
      {
        const failureCode = event.failureCode ?? 'device_revoked';
      return Object.freeze({
        ...state,
        phase: 'revoked',
        stage: 'closed',
        authenticated: false,
        connectionId: undefined,
        connectionEpoch: undefined,
        userScope: undefined,
        deviceStatus: 'revoked',
        nextReconnectAt: undefined,
        failure: Object.freeze({
          code: failureCode,
          retryable: false,
          at: event.at,
        }),
        diagnostics: appendDiagnostic(
          state.diagnostics,
          diagnostic(event.at, failureCode, 'closed', state.route?.kind),
        ),
      });
      }

    case 'reset':
      return Object.freeze({
        ...initialConnectionState,
        diagnostics: appendDiagnostic(
          initialConnectionState.diagnostics,
          diagnostic(event.at, 'connection_reset', 'idle'),
        ),
      });
  }
}

function terminalPhaseFor(code: ConnectionFailureCode): ConnectionState['phase'] | null {
  if (code === 'device_revoked' || code === 'authorization_revoked') return 'revoked';
  if (INCOMPATIBLE_CODES.has(code)) return 'incompatible';
  if (AUTH_REJECTED_CODES.has(code)) return 'auth-rejected';
  return null;
}

export function failureFor(
  code: ConnectionFailureCode,
  at: number,
  retryable: boolean,
): ConnectionFailure {
  return Object.freeze({ code, retryable, at });
}
