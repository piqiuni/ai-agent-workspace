export interface ExecResult {
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  cwd: string;
  durationMs: number;
}

export type ServicePortState =
  | 'listening'
  | 'unreachable'
  | 'host-offline'
  | 'unsupported';

export interface ServiceStatusProbe {
  serviceId: string;
  hostId: string;
  port: number;
  reachable: boolean;
  state: ServicePortState;
  latencyMs: number | null;
  checkedAt: number;
  detail: string;
}

export interface ServiceInfo {
  id: string;
  hostLabel?: string;
  token?: string;
  hostId: string;
  port: number;
  label: string;
  url: string;
  publicUrl?: string | null;
  directUrl?: string | null;
  status?: ServiceStatusProbe | null;
  createdAt: number;
  lastUsedAt: number | null;
}
