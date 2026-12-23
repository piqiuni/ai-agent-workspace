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
] as const;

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
    !Array.isArray(raw.services)
  ) {
    return null;
  }

  const limits = resolveArtifactLimits(overrides);
  const diff = projectDiff(raw.changes, limits);
  const artifacts = projectArtifacts(raw.artifacts, limits);
  const services = projectServices(raw.services, limits);
  return Object.freeze({
    sessionId: raw.sessionId,
    revision: raw.revision,
    workspaceLabel: raw.workspaceLabel,
    diff,
    artifacts: artifacts.artifacts,
    services: services.services,
    truncated: diff.truncated || artifacts.omitted > 0 || services.omitted > 0,
    omittedArtifacts: artifacts.omitted,
    omittedServices: services.omitted,
  });
}
