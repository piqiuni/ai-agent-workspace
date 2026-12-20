import { resolveArtifactLimits } from './policy';
import {
  isOpaqueArtifactResource,
  isOpaqueLocalHandle,
  isRecord,
} from './validation';
import type {
  ArtifactIntentDenyReason,
  ArtifactIntentResult,
  ArtifactLimits,
  DownloadedArtifactReceipt,
  ProjectedArtifact,
} from './types';

const MIME_EXTENSION: Readonly<Record<string, string>> = Object.freeze({
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'application/pdf': 'pdf',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/wav': 'wav',
  'audio/ogg': 'ogg',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
});

const SENSITIVE_FILE_NAME = /^(?:\.ssh|\.aws|\.gnupg|\.env(?:\..*)?|\.(?:bash|zsh)_history|\.git-credentials|\.npmrc|\.netrc|\.pgpass|\.my\.cnf|id_(?:rsa|dsa|ecdsa|ed25519)|credentials(?:\.[a-z0-9]+)?|secrets?\.(?:json|ya?ml|txt)|known_hosts|.*\.(?:pem|key|p12|pfx|kdbx|ovpn))$/i;
const RESERVED_FILE_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

function denied(
  reason: ArtifactIntentDenyReason,
): Extract<ArtifactIntentResult, { readonly ok: false }> {
  return Object.freeze({ ok: false, reason });
}

function unavailableReason(
  artifact: Extract<ProjectedArtifact, { readonly kind: 'failure' }>,
): ArtifactIntentDenyReason {
  if (artifact.reason === 'permission-denied') return 'permission_denied';
  if (artifact.reason === 'too-large') return 'too_large';
  return 'artifact_unavailable';
}

export function safeShareFileName(
  title: string | null,
  mimeType: string,
): string {
  const extension = MIME_EXTENSION[mimeType] ?? 'bin';
  const basename = (title ?? '')
    .replace(/\\/g, '/')
    .split('/')
    .filter(Boolean)
    .pop() ?? '';
  const sensitive = SENSITIVE_FILE_NAME.test(basename);
  let cleaned = basename
    .replace(/[^A-Za-z0-9._ -]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/\.{2,}/g, '.')
    .replace(/^[.\s]+|[.\s]+$/g, '');
  if (cleaned.length > 96) cleaned = cleaned.slice(0, 96).replace(/[.\s]+$/g, '');
  if (!cleaned || sensitive || RESERVED_FILE_NAME.test(cleaned)) {
    cleaned = 'artifact';
  }
  if (!/\.[A-Za-z0-9]{1,10}$/.test(cleaned)) {
    cleaned = `${cleaned}.${extension}`;
  }
  return cleaned;
}

export function createDownloadIntent(
  artifact: ProjectedArtifact,
  options: {
    readonly userInitiated: boolean;
    readonly limits?: Partial<ArtifactLimits>;
  },
): ArtifactIntentResult {
  if (artifact.kind === 'failure') return denied(unavailableReason(artifact));
  if (!options.userInitiated) return denied('confirmation_required');
  const limits = resolveArtifactLimits(options.limits);
  if (artifact.byteLength > limits.maxTransferBytes) return denied('too_large');
  if (!isOpaqueArtifactResource(artifact.resource)) return denied('artifact_unavailable');
  return Object.freeze({
    ok: true,
    intent: Object.freeze({
      kind: 'download-artifact',
      artifactId: artifact.id,
      resource: artifact.resource,
      mimeType: artifact.mimeType,
      byteLength: artifact.byteLength,
      transport: 'gateway-transfer',
      requiresUserConfirmation: true,
      openAutomatically: false,
    }),
  });
}

export function createShareIntent(
  artifact: ProjectedArtifact,
  receipt: DownloadedArtifactReceipt | unknown,
  options: {
    readonly userInitiated: boolean;
    readonly limits?: Partial<ArtifactLimits>;
  },
): ArtifactIntentResult {
  if (artifact.kind === 'failure') return denied(unavailableReason(artifact));
  if (!options.userInitiated) return denied('confirmation_required');
  if (!isRecord(receipt)) return denied('invalid_receipt');
  if (receipt.status !== 'ready') {
    return denied(
      receipt.status === 'in-progress' || receipt.status === 'failed'
        ? 'transfer_not_ready'
        : 'invalid_receipt',
    );
  }
  if (receipt.artifactId !== artifact.id) return denied('transfer_mismatch');
  if (!isOpaqueLocalHandle(receipt.localHandle)) return denied('invalid_receipt');
  if (
    receipt.mimeType !== artifact.mimeType ||
    receipt.byteLength !== artifact.byteLength
  ) {
    return denied('transfer_mismatch');
  }
  if (
    typeof receipt.sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/i.test(receipt.sha256)
  ) {
    return denied('invalid_receipt');
  }
  const limits = resolveArtifactLimits(options.limits);
  if (artifact.byteLength > limits.maxTransferBytes) return denied('too_large');

  return Object.freeze({
    ok: true,
    intent: Object.freeze({
      kind: 'share-artifact',
      artifactId: artifact.id,
      localHandle: receipt.localHandle,
      mimeType: artifact.mimeType,
      fileName: safeShareFileName(artifact.title, artifact.mimeType),
      byteLength: artifact.byteLength,
      sha256: receipt.sha256.toLowerCase(),
      requiresUserConfirmation: true,
      openAutomatically: false,
    }),
  });
}
