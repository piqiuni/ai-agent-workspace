import type { HostTelemetry } from '../../lib/api';

/** Null-safe extraction of a telemetry payload from an API response. */
export function readTelemetryPayload(response: unknown): HostTelemetry | null {
  if (!response || typeof response !== 'object') return null;
  const telemetry = (response as { telemetry?: unknown }).telemetry;
  return telemetry && typeof telemetry === 'object' ? (telemetry as HostTelemetry) : null;
}

/** True when a raw error string looks like a JS exception rather than user-facing copy. */
export function looksLikeRawException(message: string | null | undefined): boolean {
  if (!message) return false;
  return /cannot read propert|is not a function|is not defined|undefined|TypeError|ReferenceError|\bat \S+\.(ts|tsx|js):\d+/i.test(message);
}

export interface TelemetryFailureView {
  label: string;
  detail: string;
}

/** Humanised pill label + raw tooltip detail for a failed telemetry job. */
export function humanizeTelemetryFailure(
  raw: string | null | undefined,
  humanLabel: string,
  fallbackDetail: string,
): TelemetryFailureView {
  const detail = (raw && raw.trim()) || fallbackDetail;
  return { label: humanLabel, detail };
}

export function hasAnyMetricData(sample: HostTelemetry | null | undefined): boolean {
  if (!sample) return false;
  const s = sample as unknown as Record<string, unknown>;
  return Boolean(
    s.cpu != null || s.cpuPercent != null || s.memory || s.disk || s.network || s.gpu ||
      s.load1 != null || s.swap || s.uptimeSec != null,
  );
}
