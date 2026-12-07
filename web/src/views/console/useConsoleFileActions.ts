import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type MediaRef, type SessionSummary, type Workspace } from '../../lib/api';
import {
  SOVREL_FILE_CONTEXT_ACTION_EVENT,
  type FileContextActionDetail,
} from '../../lib/contextMenu';
import { desktopBridge } from '../../lib/desktop';
import { basename } from '../../lib/format';
import { mediaDownloadUrl } from '../../lib/mediaTabs';
import { useT } from '../../i18n/store';
import { messageOf } from './sessionEvents';
import {
  normalizeLocalFileInput,
  workspaceIdForSession,
} from './useConsoleFileOpener';

export interface FileActionToast {
  id: number;
  message: string;
}

async function toPngBlob(blob: Blob): Promise<Blob> {
  if (blob.type === 'image/png') return blob;
  if (typeof document === 'undefined') return blob;
  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(blob);
    try {
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) return blob;
      ctx.drawImage(bitmap, 0, 0);
      const converted = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, 'image/png'),
      );
      return converted ?? blob;
    } finally {
      bitmap.close();
    }
  }
  return blob;
}

export async function copyImageToClipboardWithFallback({
  url,
  fallbackPath,
}: {
  url: string | null;
  fallbackPath: string;
}): Promise<'image' | 'path'> {
  try {
    if (
      url &&
      typeof navigator !== 'undefined' &&
      navigator.clipboard &&
      typeof navigator.clipboard.write === 'function' &&
      typeof ClipboardItem !== 'undefined'
    ) {
      const response = await fetch(url, { credentials: 'same-origin' });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const rawBlob = await response.blob();
      const pngBlob = await toPngBlob(rawBlob);
      const mime = pngBlob.type || rawBlob.type || 'image/png';
      await navigator.clipboard.write([new ClipboardItem({ [mime]: pngBlob })]);
      return 'image';
    }
  } catch {
    /* fall through to copying path */
  }
  if (fallbackPath) {
    await desktopBridge.copyText(fallbackPath);
  }
  return 'path';
}

function triggerBrowserDownload(href: string, filename: string): void {
  if (typeof document === 'undefined') return;
  const anchor = document.createElement('a');
  anchor.href = href;
  anchor.download = filename;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

export function useConsoleFileActions({
  selectedHostId,
  session,
  activeCwd = null,
  workspaces,
  openLocalFile,
  openMediaTab,
  setError,
  setFileOpenError,
}: {
  selectedHostId: string | null;
  session: SessionSummary | null;
  activeCwd?: string | null;
  workspaces: Workspace[];
  openLocalFile: (rawPath: string) => void;
  openMediaTab: (media: MediaRef) => void;
  setError: (message: string) => void;
  setFileOpenError?: (message: string) => void;
}) {
  const { t } = useT();
  const [fileToast, setFileToast] = useState<FileActionToast | null>(null);
  const toastSeqRef = useRef(0);
  const toastTimerRef = useRef<number | null>(null);

  const showToast = useCallback((message: string) => {
    toastSeqRef.current += 1;
    const id = toastSeqRef.current;
    setFileToast({ id, message });
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setFileToast((current) => (current?.id === id ? null : current));
    }, 2600);
  }, []);

  const dismissFileToast = useCallback(() => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    setFileToast(null);
  }, []);

  useEffect(
    () => () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    },
    [],
  );

  const resolveScope = useCallback(
    (override?: {
      hostId?: string | null;
      cwd?: string | null;
      workspaceId?: string | null;
    }) => {
      const hostId = override?.hostId || selectedHostId;
      const cwd = override?.cwd ?? session?.cwd ?? activeCwd ?? null;
      const workspaceId =
        override?.workspaceId ??
        workspaceIdForSession(hostId, cwd, workspaces) ??
        session?.workspaceId ??
        null;
      return { hostId, cwd, workspaceId };
    },
    [activeCwd, selectedHostId, session?.cwd, session?.workspaceId, workspaces],
  );

  const resolveMount = useCallback(
    async (input: {
      path: string | null;
      mediaUrl: string | null;
      mediaToken?: string | null;
      name?: string | null;
      hostId?: string | null;
      cwd?: string | null;
      workspaceId?: string | null;
    }): Promise<{ url: string; name: string }> => {
      const { hostId, cwd, workspaceId } = resolveScope(input);
      const cleanPath = input.path ? normalizeLocalFileInput(input.path) : '';
      if (input.mediaUrl && input.mediaToken) {
        return {
          url: input.mediaUrl,
          name: input.name || (cleanPath ? basename(cleanPath) : 'file'),
        };
      }
      if (cleanPath && hostId) {
        const mounted = await api.mountMedia(hostId, cleanPath, cwd, workspaceId);
        return {
          url: mounted.url,
          name: mounted.name || input.name || basename(cleanPath),
        };
      }
      if (input.mediaUrl) {
        return {
          url: input.mediaUrl,
          name: input.name || 'file',
        };
      }
      throw new Error(t('console.error.openFile'));
    },
    [resolveScope, t],
  );

  const reportActionError = useCallback(
    (cause: unknown, fallback: string) => {
      const message = messageOf(cause, fallback);
      setFileOpenError?.(message);
      setError(message);
    },
    [setError, setFileOpenError],
  );

  const revealFile = useCallback(
    async (
      tabOrTarget: {
        path?: string | null;
        workspaceId?: string | null;
        hostId?: string | null;
        cwd?: string | null;
      },
    ) => {
      const { hostId, cwd, workspaceId } = resolveScope(tabOrTarget);
      const path = tabOrTarget.path ? normalizeLocalFileInput(tabOrTarget.path) : '';
      if (!hostId || !path) return;
      try {
        await api.revealLocalFile(hostId, path, cwd, workspaceId);
      } catch (cause) {
        reportActionError(cause, t('console.mediaTabs.revealError'));
      }
    },
    [reportActionError, resolveScope, t],
  );

  const openDefaultFile = useCallback(
    async (
      tabOrTarget: {
        path?: string | null;
        workspaceId?: string | null;
        hostId?: string | null;
        cwd?: string | null;
      },
    ) => {
      const { hostId, cwd, workspaceId } = resolveScope(tabOrTarget);
      const path = tabOrTarget.path ? normalizeLocalFileInput(tabOrTarget.path) : '';
      if (!hostId || !path) return;
      try {
        await api.openLocalFileDefault(hostId, path, cwd, workspaceId);
      } catch (cause) {
        reportActionError(cause, t('console.mediaTabs.openDefaultError'));
      }
    },
    [reportActionError, resolveScope, t],
  );

  const copyFilePath = useCallback(
    async (target: { path?: string | null; url?: string | null; name?: string | null }) => {
      const value = target.path || target.url || target.name || '';
      if (!value) return;
      try {
        await desktopBridge.copyText(value);
        showToast(t('console.transcript.copiedPath'));
      } catch (cause) {
        reportActionError(cause, t('console.mediaTabs.copyError'));
      }
    },
    [reportActionError, showToast, t],
  );

  const copyImageFile = useCallback(
    async (target: {
      path: string | null;
      mediaUrl: string | null;
      mediaToken?: string | null;
      name?: string | null;
      hostId?: string | null;
      cwd?: string | null;
      workspaceId?: string | null;
    }) => {
      const fallbackPath = target.path || target.mediaUrl || '';
      let resolvedUrl = target.mediaUrl;
      try {
        const mounted = await resolveMount(target);
        resolvedUrl = mounted.url;
      } catch {
        /* fallback to copying path if mount fails */
      }
      try {
        const mode = await copyImageToClipboardWithFallback({
          url: resolvedUrl,
          fallbackPath,
        });
        showToast(
          mode === 'image'
            ? t('console.mediaTabs.copiedImage')
            : t('console.mediaTabs.copiedImagePathFallback'),
        );
      } catch (cause) {
        reportActionError(cause, t('console.mediaTabs.copyError'));
      }
    },
    [reportActionError, resolveMount, showToast, t],
  );

  const downloadFile = useCallback(
    async (target: {
      path: string | null;
      mediaUrl: string | null;
      mediaToken?: string | null;
      name?: string | null;
      hostId?: string | null;
      cwd?: string | null;
      workspaceId?: string | null;
    }) => {
      try {
        const mounted = await resolveMount(target);
        const downloadHref = mediaDownloadUrl(mounted.url);
        const response = await fetch(downloadHref, { credentials: 'same-origin' });
        if (!response.ok) {
          let detail = `HTTP ${response.status}`;
          try {
            const payload = (await response.json()) as { error?: string };
            if (payload?.error) detail = payload.error;
          } catch {
            /* keep status */
          }
          throw new Error(detail);
        }
        const blob = await response.blob();
        if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
          const objectUrl = URL.createObjectURL(blob);
          triggerBrowserDownload(objectUrl, mounted.name);
          window.setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
        } else {
          triggerBrowserDownload(downloadHref, mounted.name);
        }
        showToast(t('console.mediaTabs.downloadStarted', { name: mounted.name }));
      } catch (cause) {
        reportActionError(cause, t('console.mediaTabs.downloadError'));
      }
    },
    [reportActionError, resolveMount, showToast, t],
  );

  const handleContextAction = useCallback(
    async (detail: FileContextActionDetail) => {
      if (detail.action === 'preview') {
        if (detail.mediaUrl && detail.mediaToken) {
          openMediaTab({
            kind: detail.mediaKind ?? 'file',
            url: detail.mediaUrl,
            media: detail.mediaToken,
            path: detail.path ?? undefined,
            name: detail.name ?? (detail.path ? basename(detail.path) : undefined),
            workspaceId: detail.workspaceId,
          });
          return;
        }
        if (detail.path) {
          openLocalFile(detail.path);
          return;
        }
        if (detail.mediaUrl) {
          openMediaTab({
            kind: detail.mediaKind ?? 'image',
            url: detail.mediaUrl,
            name: detail.name ?? undefined,
          });
        }
        return;
      }
      if (detail.action === 'open-default') {
        await openDefaultFile(detail);
        return;
      }
      if (detail.action === 'reveal') {
        await revealFile(detail);
        return;
      }
      if (detail.action === 'copy-path') {
        await copyFilePath({
          path: detail.path,
          url: detail.mediaUrl,
          name: detail.name,
        });
        return;
      }
      if (detail.action === 'copy-image') {
        await copyImageFile(detail);
        return;
      }
      if (detail.action === 'download') {
        await downloadFile(detail);
      }
    },
    [
      copyFilePath,
      copyImageFile,
      downloadFile,
      openDefaultFile,
      openLocalFile,
      openMediaTab,
      revealFile,
    ],
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onFileContextAction = (event: Event) => {
      const detail = (event as CustomEvent<FileContextActionDetail>).detail;
      if (!detail) return;
      void handleContextAction(detail);
    };
    window.addEventListener(SOVREL_FILE_CONTEXT_ACTION_EVENT, onFileContextAction);
    return () => {
      window.removeEventListener(SOVREL_FILE_CONTEXT_ACTION_EVENT, onFileContextAction);
    };
  }, [handleContextAction]);

  return {
    fileToast,
    dismissFileToast,
    revealFile,
    openDefaultFile,
    copyFilePath,
    copyImageFile,
    downloadFile,
    artifactActions: {
      onRevealFile: (tab: MediaRef) => { void revealFile(tab); },
      onOpenDefault: (tab: MediaRef) => { void openDefaultFile(tab); },
      onCopyPath: (tab: MediaRef) => { void copyFilePath(tab); },
      onDownloadFile: (tab: MediaRef) => {
        void downloadFile({
          path: tab.path ?? null,
          mediaUrl: tab.url,
          mediaToken: tab.media ?? null,
          name: tab.name ?? null,
          workspaceId: tab.workspaceId ?? null,
        });
      },
    },
  };
}
