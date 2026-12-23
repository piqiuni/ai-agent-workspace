import { projectArtifacts } from './artifactProjection';
import { projectDiff } from './diffModel';
import { resolveArtifactLimits } from './policy';
import { projectServices } from './servicePreview';
import {
  hasExactKeys,
  isPositiveSafeInteger,
  isRecord,
  isSafeText,
} from './validation';
import type { ArtifactLimits, ArtifactSnapshot } from './types';

const SNAPSHOT_KEYS = [
  'sessionId',
  'revision',
  'workspaceLabel',
  'changes',
  'artifacts',
  'services',
  'truncated',
  'omitted',
] as const;

function parseOmitted(value: unknown): {
  readonly changes: number;
  readonly artifacts: number;
  readonly services: number;
} | null {
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) => key !== 'changes' && key !== 'artifacts' && key !== 'services',
    ) ||
    !Number.isSafeInteger(value.changes) ||
    !Number.isSafeInteger(value.artifacts) ||
    !Number.isSafeInteger(value.services) ||
    (value.changes as number) < 0 ||
    (value.artifacts as number) < 0 ||
    (value.services as number) < 0
  ) {
    return null;
  }
  return Object.freeze({
    changes: value.changes as number,
    artifacts: value.artifacts as number,
    services: value.services as number,
  });
}

export function projectArtifactSnapshot(
  raw: unknown,
  overrides?: Partial<ArtifactLimits>,
  expectedSessionId?: string,
): ArtifactSnapshot | null {
  if (
    !isRecord(raw) ||
    !hasExactKeys(raw, SNAPSHOT_KEYS) ||
    !isSafeText(raw.sessionId, 2_048) ||
    (expectedSessionId !== undefined && raw.sessionId !== expectedSessionId) ||
    !isPositiveSafeInteger(raw.revision) ||
    !isSafeText(raw.workspaceLabel, 200) ||
    !Array.isArray(raw.changes) ||
    !Array.isArray(raw.artifacts) ||
    !Array.isArray(raw.services) ||
    typeof raw.truncated !== 'boolean'
  ) {
    return null;
  }

  const serverOmitted = parseOmitted(raw.omitted);
  if (!serverOmitted) return null;
  const limits = resolveArtifactLimits(overrides);
  const diff = projectDiff(raw.changes, limits);
  const artifacts = projectArtifacts(raw.artifacts, limits);
  const services = projectServices(raw.services, limits);
  const omittedChanges = serverOmitted.changes + diff.omittedFiles;
  const omittedArtifacts = serverOmitted.artifacts + artifacts.omitted;
  const omittedServices = serverOmitted.services + services.omitted;
  return Object.freeze({
    sessionId: raw.sessionId,
    revision: raw.revision,
    workspaceLabel: raw.workspaceLabel,
    diff,
    artifacts: artifacts.artifacts,
    services: services.services,
    truncated:
      raw.truncated ||
      diff.truncated ||
      omittedChanges > 0 ||
      omittedArtifacts > 0 ||
      omittedServices > 0,
    omittedChanges,
    omittedArtifacts,
    omittedServices,
  });
}
