export const MOBILE_DIAGNOSTICS_MAX_HOSTS = 64;
export const MOBILE_DIAGNOSTICS_MAX_CAPABILITIES = 64;

export const MOBILE_GATEWAY_HEALTH_STATUSES = [
  'healthy',
  'degraded',
  'offline',
] as const;
export type MobileGatewayHealthStatus =
  (typeof MOBILE_GATEWAY_HEALTH_STATUSES)[number];

export const MOBILE_HOST_DIAGNOSTIC_KINDS = [
  'local',
  'ssh',
  'ws',
  'agent',
  'unknown',
] as const;
export type MobileHostDiagnosticKind =
  (typeof MOBILE_HOST_DIAGNOSTIC_KINDS)[number];

export interface MobileDiagnosticsHostSummary {
  readonly id: string;
  readonly name: string;
  readonly kind: MobileHostDiagnosticKind;
  readonly availability: 'reachable' | 'offline' | 'unknown';
  readonly enabled: boolean;
}

export interface MobileDiagnosticsCapabilitySummary {
  readonly id: string;
  readonly revision: number;
  readonly support: 'supported' | 'unsupported' | 'unknown';
  readonly methodCount: number;
}

export interface MobileDiagnosticsTransportSummary {
  readonly relayConfigured: boolean;
  readonly relayActiveRoutes: number;
  readonly sshEnabled: boolean;
  readonly p2pEnabled: boolean;
  readonly noiseReady: boolean;
}

export interface MobileDiagnosticsHostCounts {
  readonly total: number;
  readonly reachable: number;
  readonly offline: number;
  readonly unknown: number;
}

export interface MobileDiagnosticsSnapshot {
  readonly gatewayVersion: string;
  readonly health: MobileGatewayHealthStatus;
  readonly uptimeSeconds: number;
  readonly checkedAt: number;
  readonly transport: MobileDiagnosticsTransportSummary;
  readonly hostSummary: MobileDiagnosticsHostCounts;
  readonly hosts: readonly MobileDiagnosticsHostSummary[];
  readonly hostsTruncated: boolean;
  readonly capabilities: readonly MobileDiagnosticsCapabilitySummary[];
  readonly capabilitiesTruncated: boolean;
  readonly serviceCount: number;
  readonly activeDeviceCount: number;
  readonly truncated: boolean;
}

export type MobileDiagnosticsGatewayErrorCode =
  | 'permission-denied'
  | 'unsupported'
  | 'offline'
  | 'revoked'
  | 'auth-rejected'
  | 'incompatible'
  | 'timeout'
  | 'invalid'
  | 'unknown';

export class MobileDiagnosticsGatewayError extends Error {
  readonly code: MobileDiagnosticsGatewayErrorCode;

  constructor(code: MobileDiagnosticsGatewayErrorCode) {
    super(code);
    this.name = 'MobileDiagnosticsGatewayError';
    this.code = code;
  }
}

export interface MobileDiagnosticsGatewayClient {
  readSnapshot(): Promise<MobileDiagnosticsSnapshot>;
}

export type MobileDiagnosticsPhase =
  | 'idle'
  | 'loading'
  | 'ready'
  | 'stale'
  | 'offline'
  | 'timeout'
  | 'permission-denied'
  | 'unsupported'
  | 'revoked'
  | 'auth-rejected'
  | 'incompatible'
  | 'error'
  | 'disposed';

export type MobileDiagnosticsErrorCode =
  | 'diagnostics_permission_denied'
  | 'diagnostics_unsupported'
  | 'diagnostics_revoked'
  | 'diagnostics_auth_rejected'
  | 'diagnostics_incompatible'
  | 'diagnostics_timeout'
  | 'diagnostics_offline'
  | 'diagnostics_invalid'
  | 'diagnostics_unknown'
  | 'diagnostics_unavailable';

export interface MobileDiagnosticsState {
  readonly phase: MobileDiagnosticsPhase;
  readonly snapshot: MobileDiagnosticsSnapshot | null;
  readonly cached: boolean;
  readonly cachedAt: number | null;
  readonly errorCode: MobileDiagnosticsErrorCode | null;
  readonly revision: number;
}

export const INITIAL_MOBILE_DIAGNOSTICS_STATE: MobileDiagnosticsState = Object.freeze({
  phase: 'idle',
  snapshot: null,
  cached: false,
  cachedAt: null,
  errorCode: null,
  revision: 0,
});
