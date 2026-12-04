export interface ExecResult {
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  cwd: string;
  durationMs: number;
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
  createdAt: number;
  lastUsedAt: number | null;
}
