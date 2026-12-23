import type { MobileRouteDescriptor } from '../../security/contracts';

export type MobileRouteKind = MobileRouteDescriptor['kind'];

export interface RoutePolicy {
  readonly preferredKinds: readonly MobileRouteKind[];
  readonly allowAutomaticFallback: boolean;
  readonly failureCooldownMs: number;
}

export interface RouteHealth {
  readonly routeKey: string;
  readonly kind: MobileRouteKind;
  readonly status: 'unknown' | 'healthy' | 'unhealthy';
  readonly consecutiveFailures: number;
  readonly lastFailureCode: string | null;
  readonly lastCheckedAt: number | null;
  readonly retryAt: number | null;
}

export interface RouteDiagnostic {
  readonly at: number;
  readonly code: string;
  readonly routeKey?: string;
  readonly retryable: boolean;
}

export type RouteManagerPhase =
  | 'idle'
  | 'connecting'
  | 'ready'
  | 'reconnecting'
  | 'blocked'
  | 'disposed';

export type RouteBlockReason =
  | 'write_in_flight'
  | 'write_outcome_unknown'
  | 'route_switch_failed'
  | 'transport_lost';

export interface RouteWriteState {
  readonly inFlightOperationIds: readonly string[];
  readonly unknownOperationIds: readonly string[];
}

export interface RouteManagerState {
  readonly phase: RouteManagerPhase;
  readonly activeRouteKey: string | null;
  readonly activeGeneration: number | null;
  readonly authenticated: boolean;
  readonly capabilityDigest: string | null;
  readonly capabilitiesReady: boolean;
  readonly capabilityRevision: number;
  readonly resyncRequired: boolean;
  readonly cursor: string | null;
  readonly manualPreference: {
    readonly routeKey: string;
    readonly strict: boolean;
  } | null;
  readonly blockedReason: RouteBlockReason | null;
  readonly writes: RouteWriteState;
  readonly health: readonly RouteHealth[];
  readonly diagnostics: readonly RouteDiagnostic[];
}

export interface RouteConnectInput {
  readonly route: MobileRouteDescriptor;
  readonly routeKey: string;
  readonly generation: number;
  readonly freshAuthentication: true;
  readonly signal: AbortSignal;
}

export interface RouteResyncRequest {
  readonly cursor: string | null;
  readonly generation: number;
  readonly reason: 'initial' | 'route_switch' | 'transport_reconnect' | 'gap';
  readonly signal: AbortSignal;
}

export interface RouteResyncSnapshot {
  readonly cursor: string;
  readonly authenticated: true;
  readonly capabilityDigest: string;
}

export interface RouteSession {
  readonly authenticated: true;
  readonly protocolVersion: 1;
  readonly capabilityDigest: string;
  resync(request: RouteResyncRequest): Promise<RouteResyncSnapshot>;
  close(): Promise<void>;
}

export interface RouteConnector {
  connect(input: RouteConnectInput): Promise<RouteSession>;
}

export interface RouteConnectionResult {
  readonly ok: boolean;
  readonly routeKey: string | null;
  readonly reason?:
    | 'no_matching_route'
    | 'all_routes_failed'
    | 'manual_route_unknown'
    | 'transition_in_progress';
}

export interface RouteSwitchResult {
  readonly ok: boolean;
  readonly routeKey: string | null;
  readonly reason?:
    | 'no_matching_route'
    | 'all_routes_failed'
    | 'manual_route_unknown'
    | 'write_in_flight'
    | 'write_outcome_unknown'
    | 'transition_in_progress';
}

export interface RouteSwitchOptions {
  readonly strict?: boolean;
  readonly recovery?: boolean;
}

export interface RouteFrame {
  readonly routeKey: string;
  readonly generation: number;
  readonly sequence: number;
}

export type RouteFrameResult =
  | { readonly status: 'accepted'; readonly sequence: number }
  | { readonly status: 'duplicate'; readonly sequence: number }
  | { readonly status: 'resync_required' }
  | { readonly status: 'rejected'; readonly reason: string };

export interface RouteManagerOptions {
  readonly routes: readonly MobileRouteDescriptor[];
  readonly policy: RoutePolicy;
  readonly connector: RouteConnector;
  readonly now?: () => number;
  readonly initialCursor?: string | null;
  readonly maxDiagnostics?: number;
  readonly disposeTimeoutMs?: number;
}

export const DEFAULT_ROUTE_POLICY: RoutePolicy = Object.freeze({
  preferredKinds: Object.freeze(['ssh', 'relay'] as const),
  allowAutomaticFallback: true,
  failureCooldownMs: 15_000,
});
