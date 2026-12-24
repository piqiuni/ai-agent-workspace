export const MOBILE_SERVICES_MAX_ITEMS = 64;

export const MOBILE_SERVICE_STATES = [
  'available',
  'confirmation-required',
  'host-offline',
  'permission-denied',
] as const;
export type MobileServiceState = (typeof MOBILE_SERVICE_STATES)[number];

export const MOBILE_SERVICE_HOST_AVAILABILITIES = [
  'reachable',
  'offline',
  'unknown',
] as const;
export type MobileServiceHostAvailability =
  (typeof MOBILE_SERVICE_HOST_AVAILABILITIES)[number];

export interface MobileServiceSummary {
  readonly id: string;
  readonly label: string;
  readonly hostId: string;
  readonly hostName: string;
  readonly hostAvailability: MobileServiceHostAvailability;
  readonly port: number;
  readonly canOpen: boolean;
  readonly state: MobileServiceState;
  readonly createdAt: number;
  readonly lastUsedAt: number | null;
}

export interface MobileServicesListPayload {
  readonly services: readonly MobileServiceSummary[];
  readonly totalCount: number;
  readonly truncated: boolean;
}

export type MobileServicesGatewayErrorCode =
  | 'permission-denied'
  | 'unsupported'
  | 'offline'
  | 'revoked'
  | 'auth-rejected'
  | 'incompatible'
  | 'timeout'
  | 'invalid'
  | 'unknown';

export class MobileServicesGatewayError extends Error {
  readonly code: MobileServicesGatewayErrorCode;

  constructor(code: MobileServicesGatewayErrorCode) {
    super(code);
    this.name = 'MobileServicesGatewayError';
    this.code = code;
  }
}

export interface MobileServicesGatewayClient {
  listServices(): Promise<MobileServicesListPayload>;
}

export type MobileServicesPhase =
  | 'idle'
  | 'loading'
  | 'ready'
  | 'empty'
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

export type MobileServicesErrorCode =
  | 'services_permission_denied'
  | 'services_unsupported'
  | 'services_revoked'
  | 'services_auth_rejected'
  | 'services_incompatible'
  | 'services_timeout'
  | 'services_offline'
  | 'services_invalid'
  | 'services_unknown'
  | 'services_unavailable';

export interface MobileServicesState {
  readonly phase: MobileServicesPhase;
  readonly services: readonly MobileServiceSummary[];
  readonly totalCount: number;
  readonly truncated: boolean;
  readonly cached: boolean;
  readonly cachedAt: number | null;
  readonly errorCode: MobileServicesErrorCode | null;
  readonly revision: number;
}

export const INITIAL_MOBILE_SERVICES_STATE: MobileServicesState = Object.freeze({
  phase: 'idle',
  services: Object.freeze([]),
  totalCount: 0,
  truncated: false,
  cached: false,
  cachedAt: null,
  errorCode: null,
  revision: 0,
});
