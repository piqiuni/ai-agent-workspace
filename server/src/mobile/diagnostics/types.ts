import type { MobileAuthContext } from "../protocol/types.js";

export const MOBILE_DIAGNOSTICS_MAX_CONTROL_BYTES = 32 * 1024;
export const MOBILE_DIAGNOSTICS_MAX_HOSTS = 64;
export const MOBILE_DIAGNOSTICS_MAX_CAPABILITIES = 64;

export const MOBILE_GATEWAY_HEALTH_STATUSES = [
  "healthy",
  "degraded",
  "offline",
] as const;
export type MobileGatewayHealthStatus =
  (typeof MOBILE_GATEWAY_HEALTH_STATUSES)[number];

export const MOBILE_HOST_DIAGNOSTIC_KINDS = [
  "local",
  "ssh",
  "ws",
  "agent",
  "unknown",
] as const;
export type MobileHostDiagnosticKind =
  (typeof MOBILE_HOST_DIAGNOSTIC_KINDS)[number];

export interface MobileDiagnosticsHostSummary {
  readonly id: string;
  readonly name: string;
  readonly kind: MobileHostDiagnosticKind;
  readonly availability: "reachable" | "offline" | "unknown";
  readonly enabled: boolean;
}

export interface MobileDiagnosticsCapabilitySummary {
  readonly id: string;
  readonly revision: number;
  readonly support: "supported" | "unsupported" | "unknown";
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

/**
 * Sanitized, read-only mobile diagnostics snapshot. Raw host paths, SSH
 * targets/keys, relay origins/route IDs, Noise executable paths, environment
 * variables, IP addresses, and secrets are intentionally excluded.
 */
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

export interface MobileDiagnosticsReadModel {
  readSnapshot(
    auth: MobileAuthContext,
    signal?: AbortSignal,
  ): Promise<MobileDiagnosticsSnapshot>;
}
