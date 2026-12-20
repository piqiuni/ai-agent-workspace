import type { ControlHttpStats } from "../control/controlHttpServer.js";
import type { ControlPlaneMetricsSnapshot } from "../control/types.js";
import type { RelayServerStats } from "../server.js";

export interface PublicServiceTelemetry {
  readonly started: boolean;
  readonly ready: boolean;
  readonly stopping: boolean;
  readonly persistenceHealthy: boolean;
  readonly persistenceFailures: number;
  readonly retentionFailures: number;
  readonly backupsCreated: number;
}

export interface PublicRelayObservabilityInput {
  readonly generatedAt: number;
  readonly service: PublicServiceTelemetry;
  readonly controlPlane: ControlPlaneMetricsSnapshot;
  readonly dataPlane: RelayServerStats;
  readonly http: ControlHttpStats;
}

export interface PublicRelayObservabilitySnapshot {
  readonly schemaVersion: 1;
  readonly generatedAt: number;
  readonly service: PublicServiceTelemetry;
  readonly controlPlane: ControlPlaneMetricsSnapshot;
  readonly dataPlane: RelayServerStats;
  readonly http: ControlHttpStats;
}

const JOIN_DENY_REASONS = [
  "invalid_request",
  "unknown_route",
  "account_inactive",
  "route_inactive",
  "device_inactive",
  "credential_invalid",
  "credential_expired",
  "credential_reused",
  "credential_revoked",
  "rate_limited",
  "internal_error",
] as const;

export function buildPublicRelayObservability(
  input: PublicRelayObservabilityInput,
): PublicRelayObservabilitySnapshot {
  return Object.freeze({
    schemaVersion: 1,
    generatedAt: input.generatedAt,
    service: Object.freeze({ ...input.service }),
    controlPlane: input.controlPlane,
    dataPlane: Object.freeze({ ...input.dataPlane }),
    http: Object.freeze({ ...input.http }),
  });
}

function numeric(value: number): string {
  return Number.isFinite(value) ? String(value) : "0";
}

function block(
  lines: string[],
  name: string,
  type: "counter" | "gauge",
  help: string,
  samples: readonly string[],
): void {
  lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, ...samples);
}

export function renderPublicRelayPrometheus(
  snapshot: PublicRelayObservabilitySnapshot,
): string {
  const lines: string[] = [];
  const { service, controlPlane: control, dataPlane: data, http } = snapshot;
  const joinsAllowed = control.joins.allowed;
  const joinsDenied = Object.values(control.joins.denied).reduce(
    (sum, count) => sum + count,
    0,
  );

  block(lines, "sovrel_relay_public_up", "gauge", "Whether the public Relay is running.", [
    `sovrel_relay_public_up ${service.started && !service.stopping ? "1" : "0"}`,
  ]);
  block(lines, "sovrel_relay_public_ready", "gauge", "Whether the public Relay is ready.", [
    `sovrel_relay_public_ready ${service.ready ? "1" : "0"}`,
  ]);
  block(
    lines,
    "sovrel_relay_public_persistence_healthy",
    "gauge",
    "Whether the latest persistent state write succeeded.",
    [`sovrel_relay_public_persistence_healthy ${service.persistenceHealthy ? "1" : "0"}`],
  );
  block(
    lines,
    "sovrel_relay_public_persistence_failures_total",
    "counter",
    "Total persistent state write failures.",
    [`sovrel_relay_public_persistence_failures_total ${numeric(service.persistenceFailures)}`],
  );
  block(
    lines,
    "sovrel_relay_public_retention_failures_total",
    "counter",
    "Total scheduled or administrative retention failures.",
    [`sovrel_relay_public_retention_failures_total ${numeric(service.retentionFailures)}`],
  );
  block(
    lines,
    "sovrel_relay_public_backups_created_total",
    "counter",
    "Total online backups created by the service.",
    [`sovrel_relay_public_backups_created_total ${numeric(service.backupsCreated)}`],
  );
  block(
    lines,
    "sovrel_relay_public_dataplane_accepting_connections",
    "gauge",
    "Whether the opaque data plane is accepting connections.",
    [
      `sovrel_relay_public_dataplane_accepting_connections ${data.acceptingConnections ? "1" : "0"}`,
    ],
  );
  block(
    lines,
    "sovrel_relay_public_dataplane_active_routes",
    "gauge",
    "Active data-plane routes.",
    [`sovrel_relay_public_dataplane_active_routes ${numeric(data.activeRoutes)}`],
  );
  block(
    lines,
    "sovrel_relay_public_dataplane_paired_routes",
    "gauge",
    "Data-plane routes with both peers attached.",
    [`sovrel_relay_public_dataplane_paired_routes ${numeric(data.pairedRoutes)}`],
  );
  block(
    lines,
    "sovrel_relay_public_dataplane_peers",
    "gauge",
    "Attached opaque data-plane peers by role.",
    [
      `sovrel_relay_public_dataplane_peers{role="gateway"} ${numeric(data.gatewayPeers)}`,
      `sovrel_relay_public_dataplane_peers{role="mobile"} ${numeric(data.mobilePeers)}`,
    ],
  );
  block(
    lines,
    "sovrel_relay_public_dataplane_authenticated_peers",
    "gauge",
    "Authenticated data-plane peers.",
    [
      `sovrel_relay_public_dataplane_authenticated_peers ${numeric(data.authenticatedPeers)}`,
    ],
  );
  block(
    lines,
    "sovrel_relay_public_dataplane_forwarded_frames_total",
    "counter",
    "Opaque frames forwarded by the data plane.",
    [
      `sovrel_relay_public_dataplane_forwarded_frames_total ${numeric(data.forwardedFrames)}`,
    ],
  );
  block(
    lines,
    "sovrel_relay_public_dataplane_forwarded_bytes_total",
    "counter",
    "Opaque bytes forwarded by the data plane.",
    [`sovrel_relay_public_dataplane_forwarded_bytes_total ${numeric(data.forwardedBytes)}`],
  );
  block(
    lines,
    "sovrel_relay_public_dataplane_rejected_joins_total",
    "counter",
    "Rejected data-plane join attempts.",
    [`sovrel_relay_public_dataplane_rejected_joins_total ${numeric(data.rejectedJoins)}`],
  );
  block(
    lines,
    "sovrel_relay_public_dataplane_counterpart_disconnects_total",
    "counter",
    "Peer disconnects caused by a missing counterpart.",
    [
      `sovrel_relay_public_dataplane_counterpart_disconnects_total ${numeric(data.counterpartDisconnects)}`,
    ],
  );
  block(
    lines,
    "sovrel_relay_public_dataplane_slow_consumer_disconnects_total",
    "counter",
    "Slow consumer disconnects.",
    [
      `sovrel_relay_public_dataplane_slow_consumer_disconnects_total ${numeric(data.slowConsumerDisconnects)}`,
    ],
  );
  block(
    lines,
    "sovrel_relay_public_dataplane_heartbeat_timeouts_total",
    "counter",
    "Half-open peer heartbeat timeouts.",
    [
      `sovrel_relay_public_dataplane_heartbeat_timeouts_total ${numeric(data.heartbeatTimeouts)}`,
    ],
  );

  block(
    lines,
    "sovrel_relay_public_accounts_total",
    "gauge",
    "Registered public Relay accounts.",
    [`sovrel_relay_public_accounts_total ${numeric(control.accounts.total)}`],
  );
  block(
    lines,
    "sovrel_relay_public_accounts",
    "gauge",
    "Public Relay accounts by status.",
    [
      `sovrel_relay_public_accounts{status="active"} ${numeric(control.accounts.active)}`,
      `sovrel_relay_public_accounts{status="suspended"} ${numeric(control.accounts.suspended)}`,
      `sovrel_relay_public_accounts{status="revoked"} ${numeric(control.accounts.revoked)}`,
    ],
  );
  block(
    lines,
    "sovrel_relay_public_devices_total",
    "gauge",
    "Registered public Relay devices.",
    [`sovrel_relay_public_devices_total ${numeric(control.devices.total)}`],
  );
  block(
    lines,
    "sovrel_relay_public_routes_total",
    "gauge",
    "Registered public Relay routes.",
    [`sovrel_relay_public_routes_total ${numeric(control.routes.total)}`],
  );
  block(
    lines,
    "sovrel_relay_public_routes_active",
    "gauge",
    "Active public Relay routes.",
    [`sovrel_relay_public_routes_active ${numeric(control.routes.active)}`],
  );
  block(
    lines,
    "sovrel_relay_public_routes",
    "gauge",
    "Public Relay routes by lifecycle state.",
    [
      `sovrel_relay_public_routes{state="expired"} ${numeric(control.routes.expired)}`,
      `sovrel_relay_public_routes{state="revoked"} ${numeric(control.routes.revoked)}`,
    ],
  );
  block(
    lines,
    "sovrel_relay_public_credentials_total",
    "gauge",
    "Stored public Relay join credential records.",
    [`sovrel_relay_public_credentials_total ${numeric(control.credentials.total)}`],
  );
  block(
    lines,
    "sovrel_relay_public_credentials_active",
    "gauge",
    "Active public Relay join credentials.",
    [`sovrel_relay_public_credentials_active ${numeric(control.credentials.active)}`],
  );
  block(
    lines,
    "sovrel_relay_public_credentials",
    "gauge",
    "Public Relay credentials by lifecycle state.",
    [
      `sovrel_relay_public_credentials{state="used"} ${numeric(control.credentials.used)}`,
      `sovrel_relay_public_credentials{state="expired"} ${numeric(control.credentials.expired)}`,
      `sovrel_relay_public_credentials{state="revoked"} ${numeric(control.credentials.revoked)}`,
    ],
  );
  block(
    lines,
    "sovrel_relay_public_push_credentials_total",
    "gauge",
    "Stored push credential records.",
    [
      `sovrel_relay_public_push_credentials_total ${numeric(control.pushCredentials.total)}`,
    ],
  );
  block(
    lines,
    "sovrel_relay_public_joins_total",
    "counter",
    "Public Relay join authorization decisions.",
    [
      `sovrel_relay_public_joins_total{outcome="allowed"} ${numeric(joinsAllowed)}`,
      `sovrel_relay_public_joins_total{outcome="denied"} ${numeric(joinsDenied)}`,
    ],
  );
  block(
    lines,
    "sovrel_relay_public_join_denials_total",
    "counter",
    "Denied join decisions by bounded reason.",
    JOIN_DENY_REASONS.map(
      (reason) =>
        `sovrel_relay_public_join_denials_total{reason="${reason}"} ${numeric(control.joins.denied[reason])}`,
    ),
  );
  block(
    lines,
    "sovrel_relay_public_rate_limited_total",
    "counter",
    "Rate-limited join and control requests.",
    [
      `sovrel_relay_public_rate_limited_total ${numeric(control.joins.denied.rate_limited + http.rateLimitedResponses)}`,
    ],
  );
  block(
    lines,
    "sovrel_relay_public_storage_entries",
    "gauge",
    "Bounded retention-managed entries.",
    [
      `sovrel_relay_public_storage_entries{kind="audit"} ${numeric(control.storage.auditEntries)}`,
      `sovrel_relay_public_storage_entries{kind="access_metadata"} ${numeric(control.storage.accessMetadataEntries)}`,
    ],
  );
  block(
    lines,
    "sovrel_relay_public_retention_runs_total",
    "counter",
    "Completed retention passes.",
    [`sovrel_relay_public_retention_runs_total ${numeric(control.retention.runs)}`],
  );
  block(
    lines,
    "sovrel_relay_public_retention_pruned_total",
    "counter",
    "Entries pruned by retention category.",
    [
      `sovrel_relay_public_retention_pruned_total{kind="audit"} ${numeric(control.retention.prunedAudit)}`,
      `sovrel_relay_public_retention_pruned_total{kind="access_metadata"} ${numeric(control.retention.prunedAccessMetadata)}`,
      `sovrel_relay_public_retention_pruned_total{kind="credentials"} ${numeric(control.retention.prunedCredentials)}`,
      `sovrel_relay_public_retention_pruned_total{kind="push_credentials"} ${numeric(control.retention.prunedPushCredentials)}`,
      `sovrel_relay_public_retention_pruned_total{kind="routes"} ${numeric(control.retention.prunedRoutes)}`,
      `sovrel_relay_public_retention_pruned_total{kind="devices"} ${numeric(control.retention.prunedDevices)}`,
    ],
  );

  block(
    lines,
    "sovrel_relay_public_http_requests_total",
    "counter",
    "Control HTTP requests.",
    [`sovrel_relay_public_http_requests_total ${numeric(http.totalRequests)}`],
  );
  block(
    lines,
    "sovrel_relay_public_http_inflight_requests",
    "gauge",
    "In-flight control HTTP requests.",
    [`sovrel_relay_public_http_inflight_requests ${numeric(http.inflightRequests)}`],
  );
  block(
    lines,
    "sovrel_relay_public_http_unauthorized_total",
    "counter",
    "Unauthorized control HTTP requests.",
    [`sovrel_relay_public_http_unauthorized_total ${numeric(http.unauthorizedResponses)}`],
  );
  block(
    lines,
    "sovrel_relay_public_http_rate_limited_total",
    "counter",
    "Rate-limited control HTTP requests.",
    [`sovrel_relay_public_http_rate_limited_total ${numeric(http.rateLimitedResponses)}`],
  );
  block(
    lines,
    "sovrel_relay_public_http_payload_too_large_total",
    "counter",
    "Rejected oversized control HTTP payloads.",
    [
      `sovrel_relay_public_http_payload_too_large_total ${numeric(http.payloadTooLargeResponses)}`,
    ],
  );
  block(
    lines,
    "sovrel_relay_public_http_capacity_rejected_total",
    "counter",
    "Control HTTP requests rejected at capacity.",
    [
      `sovrel_relay_public_http_capacity_rejected_total ${numeric(http.capacityRejectedResponses)}`,
    ],
  );
  block(
    lines,
    "sovrel_relay_public_http_errors_total",
    "counter",
    "Internal control HTTP errors.",
    [`sovrel_relay_public_http_errors_total ${numeric(http.errorResponses)}`],
  );

  return `${lines.join("\n")}\n`;
}
