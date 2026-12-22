import type { ArtifactLimits, ExternalLinkPolicy } from './types';

export const DEFAULT_ARTIFACT_LIMITS: ArtifactLimits = Object.freeze({
  maxDiffFiles: 400,
  maxDiffLinesPerFile: 400,
  maxDiffLinesTotal: 1_200,
  maxPatchBytesPerFile: 64 * 1024,
  maxPatchBytesTotal: 512 * 1024,
  maxDiffLineCharacters: 2_000,
  maxArtifacts: 200,
  maxServices: 100,
  maxInlineTextCharacters: 60_000,
  maxImageBytes: 20 * 1024 * 1024,
  maxDocumentBytes: 25 * 1024 * 1024,
  maxMediaBytes: 200 * 1024 * 1024,
  maxTransferBytes: 200 * 1024 * 1024,
  maxUrlLength: 2_048,
});

export const DEFAULT_EXTERNAL_LINK_POLICY: ExternalLinkPolicy = Object.freeze({
  maxUrlLength: 2_048,
});

export function resolveArtifactLimits(overrides?: Partial<ArtifactLimits>): ArtifactLimits {
  if (!overrides) return DEFAULT_ARTIFACT_LIMITS;
  const merged = { ...DEFAULT_ARTIFACT_LIMITS, ...overrides };
  for (const [name, value] of Object.entries(merged)) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new RangeError(`invalid_artifact_limit:${name}`);
    }
  }
  return Object.freeze(merged);
}
