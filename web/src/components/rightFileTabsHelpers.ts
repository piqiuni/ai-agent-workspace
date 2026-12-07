import { useEffect, useRef, useState, type RefObject } from 'react';
import { api, type MediaRef } from '../lib/api';
import {
  SOVREL_CONTEXT_MENU_EVENT,
  SOVREL_FILE_CONTEXT_ACTION_EVENT,
  buildFileContextMenuItems,
  type ContextMenuCustomEventDetail,
  type FileContextActionDetail,
} from '../lib/contextMenu';
import { desktopBridge } from '../lib/desktop';
import { basename } from '../lib/format';
import { mediaTabIdOf } from '../lib/mediaTabs';
import type { Translator } from '../i18n/store';

export function useMediaTabTextLoader({
  activeTab,
  resolvedActiveId,
  activeIsTextual,
  hostId,
  sessionCwd,
  fallbackError,
}: {
  activeTab: MediaRef | null;
  resolvedActiveId: string | null;
  activeIsTextual: boolean;
  hostId: string | null;
  sessionCwd: string | null;
  fallbackError: string;
}) {
  const [textState, setTextState] = useState<{
    tabId: string;
    text: string;
    loading: boolean;
    error: string;
  }>({ tabId: '', text: '', loading: false, error: '' });
  const cacheRef = useRef<Map<string, string>>(new Map());

  useEffect(() => {
    if (!activeTab || !resolvedActiveId || !activeIsTextual || !hostId) {
      setTextState({ tabId: resolvedActiveId ?? '', text: '', loading: false, error: '' });
      return;
    }
    const cached = cacheRef.current.get(resolvedActiveId);
    if (cached !== undefined) {
      setTextState({ tabId: resolvedActiveId, text: cached, loading: false, error: '' });
      return;
    }
    let alive = true;
    setTextState({ tabId: resolvedActiveId, text: '', loading: true, error: '' });
    const req = activeTab.media
      ? api.fileText(hostId, activeTab.media)
      : api.legacyFileText(hostId, activeTab.path ?? '', sessionCwd);
    void req
      .then((res) => {
        if (!alive) return;
        const cache = cacheRef.current;
        if (cache.size >= 24) {
          const oldest = cache.keys().next().value;
          if (oldest !== undefined) cache.delete(oldest);
        }
        cache.set(resolvedActiveId, res.text);
        setTextState({ tabId: resolvedActiveId, text: res.text, loading: false, error: '' });
      })
      .catch((cause: unknown) => {
        if (!alive) return;
        setTextState({
          tabId: resolvedActiveId,
          text: '',
          loading: false,
          error: cause instanceof Error ? cause.message : fallbackError,
        });
      });
    return () => {
      alive = false;
    };
  }, [activeIsTextual, activeTab, fallbackError, hostId, resolvedActiveId, sessionCwd]);

  return textState;
}

export function useMediaTabContextMenu({
  stripRef,
  tabs,
  hostId,
  sessionCwd,
  onCloseTab,
  onCloseOtherTabs,
  onRevealFile,
  onOpenDefault,
  onCopyPath,
  onDownloadFile,
  t,
}: {
  stripRef: RefObject<HTMLDivElement | null>;
  tabs: readonly MediaRef[];
  hostId: string | null;
  sessionCwd: string | null;
  onCloseTab: (tabId: string) => void;
  onCloseOtherTabs: (keepTabId: string) => void;
  onRevealFile?: (tab: MediaRef) => void;
  onOpenDefault?: (tab: MediaRef) => void;
  onCopyPath?: (tab: MediaRef) => void;
  onDownloadFile?: (tab: MediaRef) => void;
  t: Translator['t'];
}) {
  useEffect(() => {
    const strip = stripRef.current;
    if (!strip) return;
    const onTabContextMenu = (event: Event) => {
      const detail = (event as CustomEvent<ContextMenuCustomEventDetail>).detail;
      const targetEl = detail?.target instanceof Element ? detail.target : null;
      const tabId = targetEl?.closest('[data-media-tab-id]')?.getAttribute('data-media-tab-id');
      if (!detail || !tabId) return;
      const tab = tabs.find((entry) => mediaTabIdOf(entry) === tabId);
      if (!tab) return;

      const dispatchFileAction = (actionDetail: FileContextActionDetail) => {
        if (actionDetail.action === 'copy-path') {
          if (onCopyPath) onCopyPath(tab);
          else void desktopBridge.copyText(tab.path ?? tab.url);
          return;
        }
        if (actionDetail.action === 'reveal' && onRevealFile) {
          onRevealFile(tab);
          return;
        }
        if (actionDetail.action === 'open-default' && onOpenDefault) {
          onOpenDefault(tab);
          return;
        }
        if (actionDetail.action === 'download' && onDownloadFile) {
          onDownloadFile(tab);
          return;
        }
        window.dispatchEvent(
          new CustomEvent<FileContextActionDetail>(SOVREL_FILE_CONTEXT_ACTION_EVENT, {
            detail: actionDetail,
          }),
        );
      };

      const fileItems = buildFileContextMenuItems(
        {
          path: tab.path ?? null,
          mediaUrl: tab.url,
          mediaToken: tab.media ?? null,
          mediaKind: tab.kind,
          name: tab.name ?? (tab.path ? basename(tab.path) : null),
          hostId,
          cwd: sessionCwd,
          workspaceId: tab.workspaceId ?? null,
        },
        {
          preview: t('common.contextMenu.previewInRightPane'),
          openDefault: t('common.contextMenu.openWithDefaultApp'),
          revealInFolder: t('common.contextMenu.revealInFolder'),
          copyPath: t('common.contextMenu.copyPath'),
          copyImage: t('common.contextMenu.copyImage'),
          downloadFile: t('common.contextMenu.downloadFile'),
        },
        dispatchFileAction,
      ).filter((item) => item.id !== 'file-preview');

      detail.setItems([
        {
          id: 'media-tab-close',
          label: t('common.contextMenu.closeTab'),
          icon: 'x',
          onSelect: () => onCloseTab(tabId),
        },
        {
          id: 'media-tab-close-others',
          label: t('common.contextMenu.closeOtherTabs'),
          icon: 'x',
          disabled: tabs.length <= 1,
          onSelect: () => onCloseOtherTabs(tabId),
        },
        { kind: 'separator', id: 'media-tab-sep' },
        ...fileItems,
      ]);
    };
    strip.addEventListener(SOVREL_CONTEXT_MENU_EVENT, onTabContextMenu);
    return () => {
      strip.removeEventListener(SOVREL_CONTEXT_MENU_EVENT, onTabContextMenu);
    };
  }, [
    hostId,
    onCloseOtherTabs,
    onCloseTab,
    onCopyPath,
    onDownloadFile,
    onOpenDefault,
    onRevealFile,
    sessionCwd,
    stripRef,
    t,
    tabs,
  ]);
}
