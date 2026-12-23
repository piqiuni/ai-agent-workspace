import { DEFAULT_ARTIFACT_LIMITS, resolveArtifactLimits } from './policy';
import {
  hasAllowedKeys,
  hasExactKeys,
  isNonNegativeSafeInteger,
  isOpaqueArtifactResource,
  isRecord,
  isSafeIdentifier,
  isSafeText,
  truncateCodePoints,
} from './validation';
import type {
  ArtifactFailurePlaceholder,
  ArtifactFailureReason,
  ArtifactLimits,
  DocumentArtifactProjection,
  ImageArtifactProjection,
  MediaArtifactProjection,
  ProjectedArtifact,
} from './types';

const READY_BASE_KEYS = [
  'id',
  'kind',
  'title',
  'mimeType',
  'byteLength',
  'resource',
  'state',
] as const;
const FAILURE_BASE_KEYS = ['id', 'kind', 'title', 'state'] as const;
const FAILURE_STATES = new Set(['failed', 'unsupported', 'permission-denied', 'expired']);
const FAILURE_REASONS = new Set<ArtifactFailureReason>([
  'failed',
  'unsupported',
  'permission-denied',
  'expired',
  'too-large',
  'invalid',
]);

const IMAGE_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);
const DOCUMENT_MIME_TYPES = new Map<string, DocumentArtifactProjection['presentation']>([
  ['text/plain', 'text'],
  ['text/markdown', 'markdown'],
  ['application/pdf', 'pdf'],
]);
const MEDIA_MIME_TYPES = new Map<string, 'audio' | 'video'>([
  ['audio/mpeg', 'audio'],
  ['audio/mp4', 'audio'],
  ['audio/aac', 'audio'],
  ['audio/wav', 'audio'],
  ['audio/ogg', 'audio'],
  ['video/mp4', 'video'],
  ['video/webm', 'video'],
  ['video/quicktime', 'video'],
]);

const MAX_DIMENSION = 32_768;
const MAX_DURATION_MS = 7 * 24 * 60 * 60 * 1_000;
const ANSI_PATTERN = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001b\\))/g;
const DOCUMENT_CONTROL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

export type PreviewFailureReason =
  | 'load-failed'
  | 'permission-denied'
  | 'expired'
  | 'unsupported';

function previousKindFor(
  kind: unknown,
): ArtifactFailurePlaceholder['previousKind'] {
  if (kind === 'image') return 'image';
  if (kind === 'document') return 'document';
  if (kind === 'audio' || kind === 'video') return 'media';
  return null;
}

export function createArtifactFailurePlaceholder(input: {
  readonly id: string;
  readonly title: string | null;
  readonly reason: ArtifactFailureReason;
  readonly detailCode: string;
  readonly previousKind?: ArtifactFailurePlaceholder['previousKind'];
  readonly reservedAspectRatio?: number | null;
}): ArtifactFailurePlaceholder {
  const id = isSafeIdentifier(input.id, 128) ? input.id : 'artifact-failure';
  const title =
    typeof input.title === 'string' && isSafeText(input.title, 240)
      ? input.title
      : null;
  const reason = FAILURE_REASONS.has(input.reason) ? input.reason : 'invalid';
  const detailCode = /^[a-z0-9][a-z0-9._-]{0,79}$/.test(input.detailCode)
    ? input.detailCode
    : 'artifact_failure';
  const previousKind =
    input.previousKind === 'image' ||
    input.previousKind === 'document' ||
    input.previousKind === 'media'
      ? input.previousKind
      : null;
  const reservedAspectRatio =
    typeof input.reservedAspectRatio === 'number' &&
    Number.isFinite(input.reservedAspectRatio) &&
    input.reservedAspectRatio > 0
      ? Math.round(
          Math.min(4, Math.max(0.25, input.reservedAspectRatio)) * 1_000,
        ) / 1_000
      : null;
  return Object.freeze({
    kind: 'failure',
    id,
    title,
    reason,
    detailCode,
    previousKind,
    reservedAspectRatio,
  });
}

function invalidArtifact(
  raw: unknown,
  index: number,
  reason: ArtifactFailureReason,
  detailCode: string,
): ArtifactFailurePlaceholder {
  const record = isRecord(raw) ? raw : null;
  const id =
    record && isSafeIdentifier(record.id, 128)
      ? record.id
      : `artifact-invalid-${index + 1}`;
  const title = record && isSafeText(record.title, 240) ? record.title : null;
  return createArtifactFailurePlaceholder({
    id,
    title,
    reason,
    detailCode,
    previousKind: previousKindFor(record?.kind),
  });
}

function normalizedAspectRatio(width: number, height: number): number {
  const ratio = Math.min(4, Math.max(0.25, width / height));
  return Math.round(ratio * 1_000) / 1_000;
}

function readDimensions(
  record: Record<string, unknown>,
): {
  readonly width: number | null;
  readonly height: number | null;
  readonly aspectRatio: number | null;
} | null {
  const hasWidth = record.width !== undefined;
  const hasHeight = record.height !== undefined;
  if (!hasWidth && !hasHeight) {
    return { width: null, height: null, aspectRatio: null };
  }
  if (
    !hasWidth ||
    !hasHeight ||
    !isNonNegativeSafeInteger(record.width) ||
    !isNonNegativeSafeInteger(record.height) ||
    record.width < 1 ||
    record.height < 1 ||
    record.width > MAX_DIMENSION ||
    record.height > MAX_DIMENSION
  ) {
    return null;
  }
  return {
    width: record.width,
    height: record.height,
    aspectRatio: normalizedAspectRatio(record.width, record.height),
  };
}

function sanitizePreviewText(
  raw: string,
  maxCharacters: number,
): { readonly text: string; readonly truncated: boolean } {
  const bounded =
    raw.length > maxCharacters + 256
      ? raw.slice(0, maxCharacters + 256)
      : raw;
  const sanitized = bounded
    .replace(ANSI_PATTERN, '')
    .replace(/\r\n?/g, '\n')
    .replace(DOCUMENT_CONTROL_PATTERN, '');
  const clipped = truncateCodePoints(sanitized, maxCharacters);
  return {
    text: clipped.text,
    truncated: raw.length > maxCharacters || clipped.truncated,
  };
}

function projectImage(
  record: Record<string, unknown>,
  id: string,
  title: string,
  mimeType: string,
  byteLength: number,
  resource: string,
  limits: ArtifactLimits,
): ProjectedArtifact {
  if (!IMAGE_MIME_TYPES.has(mimeType)) {
    return createArtifactFailurePlaceholder({
      id,
      title,
      reason: 'unsupported',
      detailCode: 'artifact_mime_unsupported',
      previousKind: 'image',
    });
  }
  if (byteLength > limits.maxImageBytes) {
    return createArtifactFailurePlaceholder({
      id,
      title,
      reason: 'too-large',
      detailCode: 'artifact_too_large',
      previousKind: 'image',
    });
  }
  const dimensions = readDimensions(record);
  if (!dimensions) {
    return createArtifactFailurePlaceholder({
      id,
      title,
      reason: 'invalid',
      detailCode: 'artifact_dimensions_invalid',
      previousKind: 'image',
    });
  }
  const image: ImageArtifactProjection = Object.freeze({
    kind: 'image',
    id,
    title,
    mimeType,
    byteLength,
    resource,
    width: dimensions.width,
    height: dimensions.height,
    aspectRatio: dimensions.aspectRatio,
    state: 'ready',
    loading: 'on-demand',
  });
  return image;
}

function projectDocument(
  record: Record<string, unknown>,
  id: string,
  title: string,
  mimeType: string,
  byteLength: number,
  resource: string,
  limits: ArtifactLimits,
): ProjectedArtifact {
  const presentation = DOCUMENT_MIME_TYPES.get(mimeType);
  if (!presentation) {
    return createArtifactFailurePlaceholder({
      id,
      title,
      reason: 'unsupported',
      detailCode: 'artifact_mime_unsupported',
      previousKind: 'document',
    });
  }
  if (byteLength > limits.maxDocumentBytes) {
    return createArtifactFailurePlaceholder({
      id,
      title,
      reason: 'too-large',
      detailCode: 'artifact_too_large',
      previousKind: 'document',
    });
  }
  if (presentation === 'pdf') {
    if (record.text !== undefined) {
      return createArtifactFailurePlaceholder({
        id,
        title,
        reason: 'invalid',
        detailCode: 'artifact_inline_pdf_text',
        previousKind: 'document',
      });
    }
    const pdf: DocumentArtifactProjection = Object.freeze({
      kind: 'document',
      id,
      title,
      mimeType,
      byteLength,
      resource,
      presentation,
      previewText: null,
      textTruncated: false,
      requiresIsolatedViewer: true,
      state: 'ready',
    });
    return pdf;
  }

  if (record.text !== undefined && record.text !== null && typeof record.text !== 'string') {
    return createArtifactFailurePlaceholder({
      id,
      title,
      reason: 'invalid',
      detailCode: 'artifact_text_invalid',
      previousKind: 'document',
    });
  }
  if (
    record.textTruncated !== undefined &&
    typeof record.textTruncated !== 'boolean'
  ) {
    return createArtifactFailurePlaceholder({
      id,
      title,
      reason: 'invalid',
      detailCode: 'artifact_text_invalid',
      previousKind: 'document',
    });
  }
  const preview =
    typeof record.text === 'string'
      ? sanitizePreviewText(record.text, limits.maxInlineTextCharacters)
      : { text: null, truncated: false };
  const document: DocumentArtifactProjection = Object.freeze({
    kind: 'document',
    id,
    title,
    mimeType,
    byteLength,
    resource,
    presentation,
    previewText: preview.text,
    textTruncated: preview.truncated || record.textTruncated === true,
    requiresIsolatedViewer: false,
    state: 'ready',
  });
  return document;
}

function projectMedia(
  record: Record<string, unknown>,
  rawKind: 'audio' | 'video',
  id: string,
  title: string,
  mimeType: string,
  byteLength: number,
  resource: string,
  limits: ArtifactLimits,
): ProjectedArtifact {
  const mediaKind = MEDIA_MIME_TYPES.get(mimeType);
  if (!mediaKind) {
    return createArtifactFailurePlaceholder({
      id,
      title,
      reason: 'unsupported',
      detailCode: 'artifact_mime_unsupported',
      previousKind: 'media',
    });
  }
  if (mediaKind !== rawKind) {
    return createArtifactFailurePlaceholder({
      id,
      title,
      reason: 'invalid',
      detailCode: 'artifact_media_mismatch',
      previousKind: 'media',
    });
  }
  if (byteLength > limits.maxMediaBytes) {
    return createArtifactFailurePlaceholder({
      id,
      title,
      reason: 'too-large',
      detailCode: 'artifact_too_large',
      previousKind: 'media',
    });
  }

  let durationMs: number | null = null;
  if (record.durationMs !== undefined) {
    if (
      !isNonNegativeSafeInteger(record.durationMs) ||
      record.durationMs > MAX_DURATION_MS
    ) {
      return createArtifactFailurePlaceholder({
        id,
        title,
        reason: 'invalid',
        detailCode: 'artifact_duration_invalid',
        previousKind: 'media',
      });
    }
    durationMs = record.durationMs;
  }
  if (rawKind === 'audio' && (record.width !== undefined || record.height !== undefined)) {
    return createArtifactFailurePlaceholder({
      id,
      title,
      reason: 'invalid',
      detailCode: 'artifact_dimensions_invalid',
      previousKind: 'media',
    });
  }
  const dimensions = readDimensions(record);
  if (!dimensions) {
    return createArtifactFailurePlaceholder({
      id,
      title,
      reason: 'invalid',
      detailCode: 'artifact_dimensions_invalid',
      previousKind: 'media',
    });
  }

  const media: MediaArtifactProjection = Object.freeze({
    kind: 'media',
    id,
    title,
    mimeType,
    byteLength,
    resource,
    mediaKind,
    durationMs,
    width: dimensions.width,
    height: dimensions.height,
    aspectRatio: dimensions.aspectRatio,
    loading: 'on-demand',
    autoplay: false,
    state: 'ready',
  });
  return media;
}

function projectExplicitFailure(
  record: Record<string, unknown>,
  index: number,
): ArtifactFailurePlaceholder {
  if (
    !hasAllowedKeys(record, FAILURE_BASE_KEYS, ['failureCode']) ||
    !isSafeText(record.kind, 40)
  ) {
    return invalidArtifact(record, index, 'invalid', 'artifact_invalid');
  }
  const id = isSafeIdentifier(record.id, 128)
    ? record.id
    : `artifact-invalid-${index + 1}`;
  const title = isSafeText(record.title, 240) ? record.title : null;
  const state = record.state as 'failed' | 'unsupported' | 'permission-denied' | 'expired';
  const reason: ArtifactFailureReason =
    state === 'unsupported'
      ? 'unsupported'
      : state === 'permission-denied'
        ? 'permission-denied'
        : state === 'expired'
          ? 'expired'
          : 'failed';
  const detailCode =
    typeof record.failureCode === 'string' && /^[a-z0-9][a-z0-9._-]{0,79}$/.test(record.failureCode)
      ? record.failureCode
      : `artifact_${state.replace(/-/g, '_')}`;
  return createArtifactFailurePlaceholder({
    id,
    title,
    reason,
    detailCode,
    previousKind: previousKindFor(record.kind),
  });
}

export function projectArtifact(
  raw: unknown,
  index = 0,
  limits: ArtifactLimits = DEFAULT_ARTIFACT_LIMITS,
): ProjectedArtifact {
  if (!isRecord(raw)) return invalidArtifact(raw, index, 'invalid', 'artifact_invalid');

  if (typeof raw.state === 'string' && FAILURE_STATES.has(raw.state)) {
    return projectExplicitFailure(raw, index);
  }

  const kind = raw.kind;
  if (kind !== 'image' && kind !== 'document' && kind !== 'audio' && kind !== 'video') {
    if (kind !== undefined && raw.state === 'ready' && hasExactKeys(raw, READY_BASE_KEYS)) {
      return invalidArtifact(raw, index, 'unsupported', 'artifact_kind_unsupported');
    }
    return invalidArtifact(raw, index, 'invalid', 'artifact_invalid');
  }

  const optionalKeys =
    kind === 'image' || kind === 'video'
      ? ['width', 'height', ...(kind === 'video' ? ['durationMs'] : [])]
      : kind === 'document'
        ? ['text', 'textTruncated']
        : ['durationMs'];
  if (
    !hasAllowedKeys(raw, READY_BASE_KEYS, optionalKeys) ||
    raw.state !== 'ready' ||
    !isSafeIdentifier(raw.id, 128) ||
    !isSafeText(raw.title, 240) ||
    typeof raw.mimeType !== 'string' ||
    raw.mimeType.length < 1 ||
    raw.mimeType.length > 128 ||
    raw.mimeType !== raw.mimeType.trim() ||
    /[\u0000-\u001f\u007f-\u009f]/.test(raw.mimeType) ||
    !isNonNegativeSafeInteger(raw.byteLength) ||
    !isOpaqueArtifactResource(raw.resource)
  ) {
    return invalidArtifact(raw, index, 'invalid', 'artifact_invalid');
  }

  const mimeType = raw.mimeType.toLowerCase();
  if (kind === 'image') {
    return projectImage(
      raw,
      raw.id,
      raw.title,
      mimeType,
      raw.byteLength,
      raw.resource,
      limits,
    );
  }
  if (kind === 'document') {
    return projectDocument(
      raw,
      raw.id,
      raw.title,
      mimeType,
      raw.byteLength,
      raw.resource,
      limits,
    );
  }
  return projectMedia(
    raw,
    kind,
    raw.id,
    raw.title,
    mimeType,
    raw.byteLength,
    raw.resource,
    limits,
  );
}

export function projectArtifacts(
  rawArtifacts: unknown,
  overrides?: Partial<ArtifactLimits>,
): {
  readonly artifacts: readonly ProjectedArtifact[];
  readonly omitted: number;
} {
  const limits = resolveArtifactLimits(overrides);
  if (!Array.isArray(rawArtifacts)) {
    return Object.freeze({ artifacts: Object.freeze([]), omitted: 0 });
  }
  const selected = rawArtifacts.slice(0, limits.maxArtifacts);
  const seenIds = new Set<string>();
  const artifacts: ProjectedArtifact[] = [];
  selected.forEach((entry, index) => {
    const projected = projectArtifact(entry, index, limits);
    if (seenIds.has(projected.id)) {
      artifacts.push(
        createArtifactFailurePlaceholder({
          id: `artifact-duplicate-${index + 1}`,
          title: projected.title,
          reason: 'invalid',
          detailCode: 'artifact_duplicate_id',
          previousKind:
            projected.kind === 'failure' ? projected.previousKind : projected.kind,
        }),
      );
      return;
    }
    seenIds.add(projected.id);
    artifacts.push(projected);
  });
  return Object.freeze({
    artifacts: Object.freeze(artifacts),
    omitted: rawArtifacts.length - selected.length,
  });
}

export function markArtifactPreviewFailed(
  artifact: ProjectedArtifact,
  reason: PreviewFailureReason,
): ArtifactFailurePlaceholder {
  const mappedReason: ArtifactFailureReason =
    reason === 'load-failed' ? 'failed' : reason;
  const previousKind =
    artifact.kind === 'failure' ? artifact.previousKind : artifact.kind;
  const reservedAspectRatio =
    artifact.kind === 'failure'
      ? artifact.reservedAspectRatio
      : artifact.kind === 'image' ||
          (artifact.kind === 'media' && artifact.mediaKind === 'video')
        ? artifact.aspectRatio
        : null;
  return createArtifactFailurePlaceholder({
    id: artifact.id,
    title: artifact.title,
    reason: mappedReason,
    detailCode: `preview_${reason.replace(/-/g, '_')}`,
    previousKind,
    reservedAspectRatio,
  });
}
