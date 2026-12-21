import {
  ApiError,
  type Host,
  type HostProviderAuthGroup,
  type HostProviderAuthMatrix,
  type HostProviderAuthProvider,
  type ProbeResult,
  type ProviderProbe,
} from './api';

export type HostJobPhase =
  | 'idle'
  | 'loading'
  | 'success'
  | 'disabled'
  | 'error'
  | 'timeout'
  | 'skipped';

export interface HostJobState {
  phase: HostJobPhase;
  startedAt: number | null;
  finishedAt: number | null;
  lastSuccessAt: number | null;
  error: string | null;
}

export const HOST_TELEMETRY_TIMEOUT_MS = 22_000;
export const HOST_PROBE_TIMEOUT_MS = 25_000;
export const CLI_PROBE_TIMEOUT_MS = 20_000;

export function idleJob(lastSuccessAt: number | null = null): HostJobState {
  return {
    phase: 'idle',
    startedAt: null,
    finishedAt: null,
    lastSuccessAt,
    error: null,
  };
}

export function startJob(previous: HostJobState | undefined, startedAt = Date.now()): HostJobState {
  return {
    phase: 'loading',
    startedAt,
    finishedAt: null,
    lastSuccessAt: previous?.lastSuccessAt ?? null,
    error: null,
  };
}

export function finishJob(
  previous: HostJobState | undefined,
  finishedAt = Date.now(),
  lastSuccessAt: number = finishedAt,
): HostJobState {
  return {
    phase: 'success',
    startedAt: previous?.startedAt ?? null,
    finishedAt,
    lastSuccessAt,
    error: null,
  };
}

export function failJob(
  previous: HostJobState | undefined,
  phase: 'error' | 'timeout',
  error: string,
  finishedAt = Date.now(),
): HostJobState {
  return {
    phase,
    startedAt: previous?.startedAt ?? null,
    finishedAt,
    lastSuccessAt: previous?.lastSuccessAt ?? null,
    error,
  };
}

export function skipJob(previous: HostJobState | undefined, finishedAt = Date.now()): HostJobState {
  return {
    phase: 'skipped',
    startedAt: previous?.startedAt ?? null,
    finishedAt,
    lastSuccessAt: previous?.lastSuccessAt ?? null,
    error: null,
  };
}

export function disabledJob(
  previous: HostJobState | undefined,
  finishedAt = Date.now(),
): HostJobState {
  return {
    phase: 'disabled',
    startedAt: previous?.startedAt ?? null,
    finishedAt,
    lastSuccessAt: previous?.lastSuccessAt ?? null,
    error: null,
  };
}

export function isHostActionable(host: Pick<Host, 'enabled'>): boolean {
  return host.enabled !== false;
}

export function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError && cause.message) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

export function jobPhaseForFailure(
  cause: unknown,
  signal?: AbortSignal | null,
): 'error' | 'timeout' | 'skipped' | 'disabled' {
  if (signal?.reason === 'skipped') return 'skipped';
  if (signal?.reason === 'timeout') return 'timeout';
  if (
    cause instanceof ApiError &&
    (cause.payload?.kind === 'disabled' || cause.payload?.disabled === true)
  ) {
    return 'disabled';
  }
  if (cause instanceof ApiError && cause.status === 504) return 'timeout';
  const message = cause instanceof Error ? cause.message : '';
  return /timed out|timeout|aborted/i.test(message) ? 'timeout' : 'error';
}

export function telemetryStatusJobPhase(
  status: string,
): 'success' | 'disabled' | 'error' {
  if (status === 'fresh') return 'success';
  return status === 'disabled' ? 'disabled' : 'error';
}

export function probeResultJobPhase(
  probe: Pick<ProbeResult, 'ok' | 'kind'> & { disabled?: boolean },
): 'success' | 'disabled' | 'error' | 'timeout' {
  if (probe.disabled || probe.kind === 'disabled') return 'disabled';
  if (probe.ok) return 'success';
  if (probe.kind === 'timeout') return 'timeout';
  return 'error';
}

type ProviderProbeBusinessStatus = {
  availability: ProviderProbe['availability'] | null;
  errorKind?: ProviderProbe['errorKind'] | null;
};

export function providerAuthRowFromProbe(
  probe: ProviderProbe,
  now = Date.now(),
): HostProviderAuthProvider {
  return {
    provider: probe.provider,
    availability: probe.availability,
    version: probe.version,
    loginStatus: probe.loginStatus ?? null,
    cachedAt: probe.probedAt,
    expiresAt: probe.expiresAt,
    stale: probe.expiresAt <= now,
    errorKind: probe.errorKind ?? null,
  };
}

export function mergeProviderProbe(
  group: HostProviderAuthGroup | null,
  host: Pick<Host, 'id' | 'name' | 'kind'>,
  probe: ProviderProbe,
  now = Date.now(),
): HostProviderAuthGroup {
  const row = providerAuthRowFromProbe(probe, now);
  if (!group) {
    return {
      hostId: host.id,
      name: host.name,
      kind: host.kind,
      providers: [row],
    };
  }
  const index = group.providers.findIndex((entry) => entry.provider === probe.provider);
  const providers =
    index >= 0
      ? group.providers.map((entry, entryIndex) => (entryIndex === index ? row : entry))
      : [...group.providers, row];
  return { ...group, hostId: host.id, name: host.name, kind: host.kind, providers };
}

export function mergeHostProviderAuthMatrix(
  current: Readonly<Record<string, HostProviderAuthGroup>>,
  matrix: HostProviderAuthMatrix,
): Record<string, HostProviderAuthGroup> {
  const next: Record<string, HostProviderAuthGroup> = {};
  for (const group of matrix.groups) {
    const existing = current[group.hostId];
    const providers = group.providers.map((row) => {
      const known = existing?.providers.find((entry) => entry.provider === row.provider);
      return known && (known.cachedAt ?? 0) > (row.cachedAt ?? 0) ? known : row;
    });
    next[group.hostId] = { ...group, providers };
  }
  return next;
}

export function providerProbeJobPhase(
  probe: ProviderProbe,
): 'success' | 'error' | 'timeout';
export function providerProbeJobPhase(
  probe: ProviderProbeBusinessStatus,
): HostJobPhase;
export function providerProbeJobPhase(
  probe: ProviderProbeBusinessStatus,
): HostJobPhase {
  if (probe.errorKind === 'timeout') return 'timeout';
  if (probe.availability === null) return 'idle';
  if (probe.availability !== 'available' || probe.errorKind) return 'error';
  return 'success';
}

export function providerJobLastSuccessAt(
  row: HostProviderAuthProvider,
  job?: HostJobState,
): number | null {
  if (job?.lastSuccessAt) return job.lastSuccessAt;
  return providerProbeJobPhase(row) === 'success' ? row.cachedAt : null;
}
