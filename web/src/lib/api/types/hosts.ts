import type {
  HostCaseSensitivity,
  HostPlatform,
  ProviderId,
} from '../../../../../server/src/contracts.js';

export type HostKind = 'local' | 'ssh' | 'ws' | 'agent';

/**
 * How Gateway reaches a Codex app-server on an SSH Host. This is a Host
 * startup setting only; it does not grant browser WebSocket/HMR access.
 */
export type CodexSshTransport = 'proxy' | 'managed-websocket';

export interface HostInput {
  name: string;
  kind: HostKind;
  sshTarget?: string;
  /** `null` clears a stored value on update instead of leaving it untouched. */
  sshPort?: number | null;
  sshKeyPath?: string | null;
  sshKnownHostsPath?: string | null;
  codexSshTransport?: CodexSshTransport | null;
  wsUrl?: string;
  codexHome?: string;
  codexBin?: string;
  /** Local Claude CLI used by the Claude terminal and metadata scan. `null` clears it. */
  claudeBin?: string | null;
  /** AGY CLI used by the native `agy acp` adapter. `null` clears it. */
  agyBin?: string | null;
  claudeHome?: string;
  proxySocket?: string;
  enabled?: boolean;
  /** Explicitly enabled Provider adapters. Omitted means all; [] means none. */
  providers?: ProviderId[];
}

export type HostStatus = 'unknown' | 'online' | 'offline' | 'auth-required' | 'disabled';

export type HostCliStatus = 'ready' | 'missing' | 'unauthenticated' | 'error' | 'unknown';

export interface Host extends HostInput {
  id: string;
  /** Monotonic Hosts.updated_at: changes whenever the stored config changes. */
  configRevision?: number;
  status: HostStatus;
  platform?: HostPlatform;
  caseSensitivity?: HostCaseSensitivity;
  homePath?: string | null;
  /** Whether the underlying host/SSH OS transport is reachable (independent of Codex CLI). */
  hostReachable?: boolean;
  /** Readiness of the primary Agent CLI on this host. */
  cliStatus?: HostCliStatus;
  lastSeenAt: number | null;
  lastAttemptAt?: number | null;
  lastErrorAt?: number | null;
  errorKind?: string | null;
  error: string | null;
  serverVersion: string | null;
  providers?: ProviderId[];
}

export interface HostsResponse {
  hosts: Host[];
}

export interface HostHistoryEvent {
  id: string;
  hostId: string;
  hostName: string;
  hostKind: HostKind | 'unknown';
  status: 'online' | 'offline' | 'auth-required';
  previousStatus: HostStatus | 'unknown' | null;
  errorKind: string | null;
  error: string | null;
  at: number;
}

export interface HostEventsResponse {
  events: HostHistoryEvent[];
  generatedAt: number;
}

export interface HostResponse {
  host: Host;
}

export interface ProbeResult {
  ok: boolean;
  /** True when SSH/local host transport is reachable even if Codex CLI is missing. */
  sshReachable?: boolean;
  detail: string;
  codexVersion?: string;
  latencyMs?: number;
  disabled?: boolean;
  code?: string;
  lastErrorAt?: number | null;
  kind?:
    | 'disabled'
    | 'auth-required'
    | 'host-key'
    | 'unreachable'
    | 'timeout'
    | 'cli-missing'
    | 'protocol-error'
    | 'internal';
}

export type HostGpuTelemetrySource = 'nvidia-smi' | 'windows-wmi' | 'linux-pci' | 'unavailable';

export type HostGpuTelemetryStatus = 'available' | 'none' | 'unavailable';

export interface HostGpuTelemetry {
  status?: HostGpuTelemetryStatus;
  index?: number;
  name: string | null;
  percent: number | null;
  memoryUsedBytes: number | null;
  memoryTotalBytes: number | null;
  temperatureC?: number | null;
  powerWatts?: number | null;
  powerLimitWatts?: number | null;
  source: HostGpuTelemetrySource;
}

export interface HostNetworkTelemetry {
  interfaceName: string | null;
  rxBytesPerSec: number | null;
  txBytesPerSec: number | null;
  linkSpeedMbps: number | null;
  totalRxBytes?: number | null;
  totalTxBytes?: number | null;
}

export interface HostSwapTelemetry {
  usedBytes: number;
  totalBytes: number;
  percent: number;
}

export interface HostTelemetry {
  status: 'fresh' | 'stale' | 'unsupported' | 'offline' | 'error';
  sampledAt: number | null;
  expiresAt: number | null;
  cpuPercent: number | null;
  load1: number | null;
  cpuCount: number | null;
  cpuModel?: string | null;
  memory: {
    usedBytes: number;
    totalBytes: number;
    percent: number;
  } | null;
  disk: {
    mount: string;
    usedBytes: number;
    totalBytes: number;
    percent: number;
  } | null;
  gpu: HostGpuTelemetry | null;
  gpus?: HostGpuTelemetry[];
  network?: HostNetworkTelemetry | null;
  swap?: HostSwapTelemetry | null;
  uptimeSec?: number | null;
  lastAttemptAt?: number | null;
  durationMs?: number | null;
  refreshState?: 'fresh' | 'refreshing' | 'timeout' | 'error' | 'skipped';
  error: string | null;
}

export interface HostTelemetryResponse {
  telemetry: HostTelemetry;
}

export interface HostRecommendation {
  hostId: string;
  name: string;
  kind: 'local' | 'ssh' | 'agent';
  status: HostStatus;
  rank: number;
  score: number | null;
  reasons: string[];
  signals: {
    cpuPercent: number | null;
    memoryPercent: number | null;
    diskPercent: number | null;
  };
  telemetry: {
    status: HostTelemetry['status'];
    fresh: boolean;
    sampledAt: number | null;
    expiresAt: number | null;
    ageMs: number | null;
  };
}

export interface HostRecommendationExclusion {
  hostId: string;
  name: string;
  kind: HostKind;
  status: HostStatus;
  code: 'disabled' | 'unsupported' | 'stale' | 'offline' | 'error';
  detail: string;
  telemetry: HostRecommendation['telemetry'] | null;
}

export interface HostRecommendationsResponse {
  generatedAt: number;
  recommendations: HostRecommendation[];
  excluded: HostRecommendationExclusion[];
}

export interface PaseoImportedWorkspaceInfo {
  id: string;
  projectId: string | null;
  cwd: string;
  name: string;
}

export interface PaseoImportResult {
  ok: true;
  hostId: string;
  scannedAgents: number;
  addedWorkspaces: number;
  skippedWorkspaces: number;
  syncedTitles: number;
  linkedSessions: number;
  workspaces: PaseoImportedWorkspaceInfo[];
}
