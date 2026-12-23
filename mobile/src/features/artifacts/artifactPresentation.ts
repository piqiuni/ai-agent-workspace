import type { AppCopy } from '../../i18n/copy';
import type {
  ArtifactIntentDenyReason,
  DiffFile,
  DiffNoticeCode,
  ProjectedArtifact,
  ProjectedService,
} from './types';

export type ArtifactsCopy = AppCopy['artifacts'];

export function formatTemplate(
  template: string,
  values: Readonly<Record<string, string | number>>,
): string {
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key: string) => {
    const value = values[key];
    return value === undefined ? match : String(value);
  });
}

export function diffStatusText(
  status: DiffFile['status'],
  copy: ArtifactsCopy,
): string {
  if (status === 'added') return copy.added;
  if (status === 'modified') return copy.modified;
  if (status === 'deleted') return copy.deleted;
  if (status === 'renamed') return copy.renamed;
  if (status === 'untracked') return copy.untracked;
  return copy.unknownStatus;
}

export function diffNoticeText(
  code: DiffNoticeCode,
  copy: ArtifactsCopy,
): string {
  if (code === 'binary_diff_unavailable') return copy.binary;
  if (code === 'no_text_diff') return copy.noTextDiff;
  if (code === 'diff_truncated') return copy.truncated;
  return copy.unavailableDiff;
}

export function artifactFailureText(
  reason: Extract<ProjectedArtifact, { readonly kind: 'failure' }>['reason'],
  copy: ArtifactsCopy,
): string {
  if (reason === 'expired') return copy.artifactExpired;
  if (reason === 'permission-denied') return copy.artifactPermissionDenied;
  if (reason === 'unsupported') return copy.artifactUnsupported;
  if (reason === 'too-large') return copy.artifactTooLarge;
  if (reason === 'failed') return copy.artifactFailed;
  return copy.artifactInvalid;
}

export function artifactKindText(
  artifact: ProjectedArtifact,
  copy: ArtifactsCopy,
): string {
  if (artifact.kind === 'image') return copy.image;
  if (artifact.kind === 'media') {
    return artifact.mediaKind === 'audio' ? copy.audio : copy.video;
  }
  if (artifact.kind === 'document') {
    if (artifact.presentation === 'pdf') return copy.pdf;
    if (artifact.presentation === 'markdown') return copy.markdown;
    return copy.text;
  }
  return copy.previewUnavailable;
}

export function artifactStateErrorTitle(
  errorCode: string | null,
  copy: ArtifactsCopy,
): string {
  if (errorCode === 'artifacts_permission_denied') {
    return copy.artifactPermissionDenied;
  }
  if (errorCode === 'artifacts_unsupported') return copy.artifactUnsupported;
  return copy.errorTitle;
}

export function serviceFailureText(
  service: ProjectedService,
  copy: ArtifactsCopy,
): string {
  if (service.state === 'expired') return copy.serviceExpired;
  if (service.state === 'permission-denied') return copy.servicePermissionDenied;
  return copy.serviceUnavailable;
}

export function intentDenyText(
  reason: ArtifactIntentDenyReason,
  copy: ArtifactsCopy,
): string {
  if (reason === 'transfer_not_ready') return copy.uploadNotReady;
  return copy.actionBlocked;
}

export function formatDuration(durationMs: number): string {
  const seconds = Math.max(0, Math.round(durationMs / 1_000));
  return String(seconds);
}
