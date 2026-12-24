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

export const COMPOSER_IMAGE_LIMITS = {
  maxCount: 20,
  claude: {
    maxBytes: 5 * 1024 * 1024,
    maxTotalBytes: 25 * 1024 * 1024,
  },
  agy: {
    maxBytes: 8 * 1024 * 1024,
    maxTotalBytes: 24 * 1024 * 1024,
  },
} as const;

type Translate = (key: MessageKey, vars?: Record<string, string | number>) => string;

export function composerImageAccept(provider: ProviderId): string {
  return provider === 'codex'
    ? 'image/*'
    : 'image/png,image/jpeg,image/gif,image/webp';
}

export function composerImageFileError(
  files: readonly File[],
  provider: ProviderId,
  t: Translate,
  existing: readonly Pick<MediaRef, 'bytes'>[] = [],
): string | null {
  if (provider === 'codex') return null;
  const limits =
    provider === 'claude-code' ? COMPOSER_IMAGE_LIMITS.claude : COMPOSER_IMAGE_LIMITS.agy;
  const maxMb = limits.maxBytes / (1024 * 1024);
  if (existing.length + files.length > COMPOSER_IMAGE_LIMITS.maxCount) {
    return t('composer.error.imageTooMany', { limit: COMPOSER_IMAGE_LIMITS.maxCount });
  }
  for (const file of files) {
    if (!SUPPORTED_IMAGE_TYPES.has(file.type.toLowerCase())) {
      return t('composer.error.imageTypeUnsupported', { name: file.name });
    }
    if (file.size > limits.maxBytes) {
      return t('composer.error.imageTooLarge', { name: file.name, limit: maxMb });
    }
  }
  const existingBytes = existing.reduce(
    (total, attachment) => total + Math.max(0, attachment.bytes ?? 0),
    0,
  );
  const addedBytes = files.reduce((total, file) => total + file.size, 0);
  if (existingBytes + addedBytes > limits.maxTotalBytes) {
    return t('composer.error.imageTotalTooLarge', {
      limit: limits.maxTotalBytes / (1024 * 1024),
    });
  }
  return null;
}

export interface ClipboardPastePayload {
  images: File[];
  text: string;
  hasText: boolean;
}

export function pastedImageFiles(transfer: DataTransfer | null): File[] {
  if (!transfer) return [];
  if (transfer.items && typeof transfer.items.length === 'number') {
    const fromItems = Array.from(transfer.items)
      .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
      .map((item) => item.getAsFile())
      .filter((file): file is File => Boolean(file));
    if (fromItems.length > 0) return fromItems;
  }
  if (transfer.files && typeof transfer.files.length === 'number') {
    return Array.from(transfer.files).filter((file) =>
      file.type.toLowerCase().startsWith('image/'),
    );
  }
  return [];
}

export function extractClipboardPaste(transfer: DataTransfer | null): ClipboardPastePayload {
  const images = pastedImageFiles(transfer);
  if (!transfer) return { images, text: '', hasText: false };
  const text = typeof transfer.getData === 'function' ? transfer.getData('text/plain') : '';
  return {
    images,
    text,
    hasText: text.trim().length > 0,
  };
}

/**
 * Handle composer paste events. When clipboard data contains both image(s) and
 * text, attach the images WITHOUT calling `preventDefault()` so the browser
 * preserves and inserts the pasted text natively alongside the attachment.
 */
export function handleComposerPasteEvent(
  event: Pick<ClipboardEvent<HTMLTextAreaElement>, 'clipboardData' | 'preventDefault'>,
  attach: (files: readonly File[]) => void | Promise<void>,
): { images: File[]; text: string; hasText: boolean; prevented: boolean } {
  const payload = extractClipboardPaste(event.clipboardData);
  if (payload.images.length === 0) {
    return { ...payload, prevented: false };
  }
  const prevented = !payload.hasText;
  if (prevented) {
    event.preventDefault();
  }
  void attach(payload.images);
  return { ...payload, prevented };
}

export function composerAttachmentState(options: {
  attachmentCount: number;
  isCrossAgentHandoff: boolean;
  imageInputAllowed: boolean;
  imageInputBlockReason: string | null;
  hasSession: boolean;
  sendBlockReason: string | null;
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
    (options.hasSession && !options.sendBlockReason ? options.imageInputBlockReason : null) ??
    '';
  return { attachmentsBlockReason, imageWarning };
}

export interface ComposerImageBatchGate {
  readonly active: boolean;
  tryStart: () => boolean;
  finish: () => void;
}

export function createComposerImageBatchGate(): ComposerImageBatchGate {
  let active = false;
  return {
    get active() {
      return active;
    },
    tryStart() {
      if (active) return false;
      active = true;
      return true;
    },
    finish() {
      active = false;
    },
  };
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
  const attachmentsRef = useRef<MediaRef[]>([]);
  const batchGateRef = useRef<ComposerImageBatchGate | null>(null);
  if (!batchGateRef.current) batchGateRef.current = createComposerImageBatchGate();
  const batchGate = batchGateRef.current;

  const attach = async (files: FileList | readonly File[] | null) => {
    if (!files || files.length === 0) return;
    if (!hostId || !allowed || disabled) {
      setError(blockReason ?? t('composer.error.imagesUnsupported'));
      return;
    }
    const list = Array.from(files);
    const fileError = composerImageFileError(list, provider, t, attachmentsRef.current);
    if (fileError) {
      setError(fileError);
      return;
    }
    if (!batchGate.tryStart()) {
      setError(t('composer.error.imageUploadInProgress'));
      return;
    }
    setUploading(true);
    setError('');
    try {
      const next = await uploadComposerAttachments(hostId, list, t);
      const merged = [...attachmentsRef.current, ...next];
      attachmentsRef.current = merged;
      setAttachments(merged);
    } catch (cause) {
      setError(
        cause instanceof Error && cause.message
          ? cause.message
          : t('composer.error.attachmentUnavailable'),
      );
    } finally {
      batchGate.finish();
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    handleComposerPasteEvent(event, attach);
  };

  return {
    attachments,
    uploading,
    fileInputRef,
    attach,
    onPaste,
    clearAttachments: () => {
      attachmentsRef.current = [];
      setAttachments([]);
    },
    replaceAttachments: (next: MediaRef[]) => {
      attachmentsRef.current = next;
      setAttachments(next);
    },
    removeAttachment: (index: number) => {
      const next = attachmentsRef.current.filter((_, itemIndex) => itemIndex !== index);
      attachmentsRef.current = next;
      setAttachments(next);
    },
  };
}
