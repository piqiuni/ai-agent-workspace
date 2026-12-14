import { activeEvidence } from '../../../../../server/src/pm/okr/activeEvidence';
import type { MetricValue, OkrDocument, OkrEvidence, OkrKeyResult } from '../../../lib/api/pmOkr';

export function parseMetricValue(raw: string): MetricValue | undefined {
  if (raw.trim() === 'null') return null;
  if (raw.trim() === 'true') return true;
  if (raw.trim() === 'false') return false;
  if (!raw.trim()) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

/** ADR 0029 canonical tuple; never infer project identity from a bare MD ref. */
export function parseTaskReference(raw: string): { projectId: string; tracker: string; ref: string } | null {
  try {
    if (!raw.startsWith('sovrel-ref:v1:') || raw.length > 4096) return null;
    const parts: unknown = JSON.parse(raw.slice('sovrel-ref:v1:'.length));
    if (!Array.isArray(parts) || parts.length !== 4 || parts[1] !== 'work-item'
      || !parts.every(part => typeof part === 'string' && part.length > 0 && part.length <= 1024)) return null;
    return { projectId: parts[0], tracker: parts[2], ref: parts[3] };
  } catch { return null; }
}

export function measurementHistory(kr: OkrKeyResult): Array<{ event: OkrEvidence; value: MetricValue }> {
  return kr.evidence.map((event, index) => ({
    event,
    value: activeEvidence(kr.evidence.slice(0, index + 1)).current?.value ?? null,
  }));
}

export function prepareMeasurement(document: OkrDocument, kr: OkrKeyResult,
  input: { value: MetricValue; source: string; note: string; eventId: string; timestamp: string }) {
  const active = activeEvidence(kr.evidence).current;
  const event: OkrEvidence = {
    projectId: document.projectId, cycle: kr.cycle, krId: kr.krId,
    eventId: input.eventId, timestamp: input.timestamp, source: input.source,
    action: active ? 'correction' : 'measurement', value: input.value,
    ...(active ? { supersedes: active.eventId } : {}),
    ...(kr.unit ? { unit: kr.unit } : {}), ...(input.note ? { note: input.note } : {}),
  };
  return { path: document.path, expectedDigest: document.digest, event };
}

export function pendingKey(userId: string, document: OkrDocument, kr: OkrKeyResult): string {
  return `sovrel.okr.pending:${JSON.stringify([userId, document.projectId, document.path, kr.reference])}`;
}
