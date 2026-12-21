import { useRef, useState, type ClipboardEvent } from 'react';
import type { MediaRef, ProviderId } from '../../lib/api';
import type { MessageKey } from '../../i18n/types';
import { uploadComposerAttachments } from './ComposerPickers';

const SUPPORTED_IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
]);

type Translate = (key: MessageKey, vars?: Record<string, string | number>) => string;

export interface ComposerImagePolicy {
  accept: string;
  maxCount: number;
  maxBytes: number | null;
}

export function composerImagePolicy(provider: ProviderId): ComposerImagePolicy {
  if (provider === 'codex') {
    return { accept: 'image/*', maxCount: Number.POSITIVE_INFINITY, maxBytes: null };
  }
  return {
    accept: 'image/png,image/jpeg,image/gif,image/webp',
    maxCount: 20,
    maxBytes: (provider === 'claude-code' ? 5 : 8) * 1024 * 1024,
  };
}

export function composerImageFileError(
  files: readonly File[],
  provider: ProviderId,
  existingCount: number,
  t: Translate,
): string | null {
  const policy = composerImagePolicy(provider);
  if (existingCount + files.length > policy.maxCount) {
    return t('composer.error.imageTooMany', { limit: policy.maxCount });
  }
  if (provider === 'codex') return null;
  for (const file of files) {
    if (!SUPPORTED_IMAGE_TYPES.has(file.type.toLowerCase())) {
      return t('composer.error.imageTypeUnsupported', { name: file.name });
    }
    if (policy.maxBytes !== null && file.size > policy.maxBytes) {
      return t('composer.error.imageTooLarge', {
        name: file.name,
        limit: policy.maxBytes / (1024 * 1024),
      });
    }
  }
  return null;
}

export function pastedImageFiles(transfer: DataTransfer | null): File[] {
  if (!transfer) return [];
  return Array.from(transfer.items)
    .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
    .map((item) => item.getAsFile())
    .filter((file): file is File => Boolean(file));
}

export function composerAttachmentState(options: {
  attachmentCount: number;
  isCrossAgentHandoff: boolean;
  imageInputAllowed: boolean;
  imageInputBlockReason: string | null;
  hasSession: boolean;
  t: Translate;
}): { attachmentsBlockReason: string | null; imageWarning: string } {
  const attachmentsBlockReason =
    options.attachmentCount > 0 && options.isCrossAgentHandoff
      ? options.t('composer.block.handoffImages')
      : options.attachmentCount > 0 && !options.imageInputAllowed
        ? options.imageInputBlockReason ?? options.t('composer.error.imagesUnsupported')
        : null;
  const imageWarning =
    attachmentsBlockReason ??
    (options.hasSession ? options.imageInputBlockReason : null) ??
    '';
  return { attachmentsBlockReason, imageWarning };
}

export function useComposerImageAttachments(options: {
  hostId: string | null;
  provider: ProviderId;
  allowed: boolean;
  blockReason: string | null;
  disabled: boolean;
  setError: (message: string) => void;
  t: Translate;
}) {
  const { hostId, provider, allowed, blockReason, disabled, setError, t } = options;
  const [attachments, setAttachments] = useState<MediaRef[]>([]);
  const [uploading, setUploading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const attach = async (files: FileList | readonly File[] | null) => {
    if (!files || files.length === 0) return;
    if (!hostId || !allowed || disabled) {
      setError(blockReason ?? t('composer.error.imagesUnsupported'));
      return;
    }
    const list = Array.from(files);
    const fileError = composerImageFileError(list, provider, attachments.length, t);
    if (fileError) {
      setError(fileError);
      return;
    }
    setUploading(true);
    setError('');
    try {
      const next = await uploadComposerAttachments(hostId, list, t);
      setAttachments((current) => [...current, ...next]);
    } catch (cause) {
      setError(
        cause instanceof Error && cause.message
          ? cause.message
          : t('composer.error.attachmentUnavailable'),
      );
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = pastedImageFiles(event.clipboardData);
    if (files.length === 0) return;
    event.preventDefault();
    void attach(files);
  };

  return {
    attachments,
    uploading,
    fileInputRef,
    attach,
    onPaste,
    clearAttachments: () => setAttachments([]),
    replaceAttachments: (next: MediaRef[]) => setAttachments(next),
    removeAttachment: (index: number) =>
      setAttachments((current) => current.filter((_, itemIndex) => itemIndex !== index)),
  };
}
