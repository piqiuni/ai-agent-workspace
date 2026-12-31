import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import { api, type ProviderId, type SessionSummary } from '../../lib/api';
import { desktopBridge } from '../../lib/desktop';
import { buildSessionDeepLink } from '../../lib/sessionDeepLinks';
import {
  SOVREL_FORK_SESSION_EVENT,
  dispatchSessionKeyboardAction,
  resolveSessionKeyboardAction,
  type ForkSessionEventDetail,
  type SessionContextMenuHandlers,
} from '../../lib/sessionContextMenu';
import { canonicalAgentTabId } from '../../lib/workspaceTabs';
import type {
  SessionMetaTarget,
  SessionMetaToast,
} from '../../components/SessionMetaDialogs';
import type { ConsoleDialogsController } from './useConsoleDialogs';
import { messageOf, sessionKey } from './sessionEvents';
import { invalidateSessionIndexCache } from '../../lib/sessionIndexCache';
import { useT } from '../../i18n/store';

function sessionStateIdentity(
  hostId: string,
  session: SessionSummary,
): {
  provider: ProviderId;
  hostId: string;
  nativeId: string;
  identityKey?: string;
} {
  const provider: ProviderId =
    session.provider ??
    (session.id.startsWith('agy:')
      ? 'agy'
      : session.id.startsWith('claude:')
        ? 'claude-code'
        : 'codex');
  const nativeId =
    session.nativeId ??
    (provider === 'agy'
      ? session.id.replace(/^agy:/, '')
      : provider === 'claude-code'
        ? session.id.replace(/^claude:/, '')
        : session.id);
  return {
    provider,
    hostId,
    nativeId,
    identityKey: session.identityKey,
  };
}

export function applySessionRenameResult(
  entry: SessionSummary,
  nextCustomTitle: string | null,
  untitledFallback: string,
  serverTitle?: string | null,
): SessionSummary {
  const rememberedOriginal =
    entry.originalTitle ?? (entry.customTitle ? null : entry.title);
  if (nextCustomTitle) {
    return {
      ...entry,
      originalTitle: rememberedOriginal ?? entry.originalTitle ?? null,
      customTitle: nextCustomTitle,
      title: nextCustomTitle,
    };
  }
  const previewLine = entry.preview?.split(/\r?\n/)[0]?.trim() || '';
  const restoredTitle =
    serverTitle?.trim() ||
    rememberedOriginal?.trim() ||
    previewLine ||
    untitledFallback;
  return {
    ...entry,
    originalTitle: rememberedOriginal ?? entry.originalTitle ?? null,
    customTitle: null,
    title: restoredTitle,
  };
}

export function useSessionMetaActions({
  selectedHostId,
  selectedSessionId,
  session,
  unread,
  modalOpen,
  canSplit,
  selectSession,
  openAgent,
  openSecondaryTab,
  toggleSessionArchive,
  markReadSession,
  setSessionsByHost,
  setKnownSessionsByHost,
  setSession,
  setForkDialog,
  setError,
  onRefreshSessions,
}: {
  selectedHostId: string | null;
  selectedSessionId: string | null;
  session: SessionSummary | null;
  unread: ReadonlySet<string>;
  modalOpen: boolean;
  canSplit: boolean;
  selectSession: (hostId: string, sessionId: string) => void;
  openAgent: (hostId: string, sessionId: string, workspaceKey?: string | null) => void;
  openSecondaryTab?: (tabId: string) => void;
  toggleSessionArchive: (
    hostId: string,
    session: SessionSummary,
    archived: boolean,
  ) => Promise<boolean> | void;
  markReadSession: (key: string) => void;
  setSessionsByHost: Dispatch<SetStateAction<Map<string, SessionSummary[]>>>;
  setKnownSessionsByHost: Dispatch<SetStateAction<Map<string, SessionSummary[]>>>;
  setSession: Dispatch<SetStateAction<SessionSummary | null>>;
  setForkDialog: ConsoleDialogsController['setForkDialog'];
  setError: Dispatch<SetStateAction<string>>;
  onRefreshSessions?: () => void;
}) {
  const { t } = useT();
  const [renameTarget, setRenameTarget] = useState<SessionMetaTarget | null>(null);
  const [tagsTarget, setTagsTarget] = useState<SessionMetaTarget | null>(null);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<SessionMetaToast | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const toastSeqRef = useRef(0);

  const dismissToast = useCallback(() => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    setToast(null);
  }, []);

  const showToast = useCallback(
    (message: string, options?: { undoLabel?: string; onUndo?: () => void }) => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
      toastSeqRef.current += 1;
      setToast({
        id: toastSeqRef.current,
        message,
        undoLabel: options?.undoLabel,
        onUndo: options?.onUndo,
      });
      toastTimerRef.current = window.setTimeout(() => {
        toastTimerRef.current = null;
        setToast(null);
      }, 4500);
    },
    [],
  );

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  const patchLocalSessionMeta = useCallback(
    (
      hostId: string,
      sessionId: string,
      updater: (entry: SessionSummary) => SessionSummary,
    ) => {
      const apply = (current: Map<string, SessionSummary[]>) => {
        const list = current.get(hostId);
        if (!list) return current;
        let changed = false;
        const nextList = list.map((entry) => {
          if (entry.id !== sessionId) return entry;
          changed = true;
          return updater(entry);
        });
        if (!changed) return current;
        const next = new Map(current);
        next.set(hostId, nextList);
        return next;
      };
      setSessionsByHost(apply);
      setKnownSessionsByHost(apply);
      setSession((current) =>
        current && current.id === sessionId ? updater(current) : current,
      );
    },
    [setKnownSessionsByHost, setSession, setSessionsByHost],
  );

  const onOpenSession = useCallback(
    (hostId: string, target: SessionSummary) => {
      selectSession(hostId, target.id);
    },
    [selectSession],
  );

  const onOpenSessionInSplit = useCallback(
    (hostId: string, target: SessionSummary) => {
      if (!canSplit || !openSecondaryTab) {
        selectSession(hostId, target.id);
        return;
      }
      openAgent(hostId, target.id);
      openSecondaryTab(canonicalAgentTabId(hostId, target.id));
    },
    [canSplit, openAgent, openSecondaryTab, selectSession],
  );

  const onOpenSessionInNewWindow = useCallback(
    async (hostId: string, target: SessionSummary) => {
      try {
        const opened = await desktopBridge.openSessionWindow?.({
          hostId,
          sessionId: target.id,
          title: target.customTitle || target.title,
        });
        if (!opened) {
          setError(t('console.sessionMeta.popoutFailed'));
        }
      } catch (cause: unknown) {
        setError(messageOf(cause, t('console.sessionMeta.popoutFailed')));
      }
    },
    [setError, t],
  );

  const onCopyDeepLink = useCallback(
    async (_hostId: string, target: SessionSummary) => {
      const link = buildSessionDeepLink(target);
      try {
        await desktopBridge.copyText(link.url);
        showToast(t(link.copiedKey));
      } catch (cause: unknown) {
        setError(messageOf(cause, t('console.sessionMeta.copyError')));
      }
    },
    [setError, showToast, t],
  );

  const onRenameSession = useCallback(
    (hostId: string, target: SessionSummary) => {
      setTagsTarget(null);
      setRenameTarget({ hostId, session: target });
    },
    [],
  );

  const onAutoNameSession = useCallback(
    (hostId: string, target: SessionSummary) => {
      const identity = sessionStateIdentity(hostId, target);
      const prompt = (target.preview || target.title || 'session').trim();
      setBusy(true);
      void api
        .applyAutoName({
          provider: identity.provider,
          hostId: identity.hostId,
          nativeId: identity.nativeId,
          prompt,
          projectId: target.projectId ?? null,
          cwd: target.cwd ?? null,
          force: true,
        })
        .then((result) => {
          if (result.applied && result.title) {
            invalidateSessionIndexCache();
            patchLocalSessionMeta(hostId, target.id, (entry) =>
              applySessionRenameResult(
                entry,
                result.title,
                t('console.title.untitledSession'),
                result.title,
              ),
            );
            showToast(t('common.contextMenu.autoNamedToast', { title: result.title }));
          }
        })
        .catch((cause: unknown) => {
          setError(messageOf(cause, t('common.contextMenu.autoNameFailed')));
        })
        .finally(() => {
          setBusy(false);
        });
    },
    [patchLocalSessionMeta, setError, showToast, t],
  );

  const onSubmitRename = useCallback(
    (hostId: string, target: SessionSummary, customTitle: string | null) => {
      const identity = sessionStateIdentity(hostId, target);
      setBusy(true);
      void api
        .updateSessionState({
          ...identity,
          customTitle,
        })
        .then((result) => {
          invalidateSessionIndexCache();
          const serverTitle = (result as { title?: string | null }).title ?? null;
          patchLocalSessionMeta(hostId, target.id, (entry) =>
            applySessionRenameResult(
              entry,
              result.customTitle,
              t('console.title.untitledSession'),
              serverTitle,
            ),
          );
          if (!result.customTitle && !target.originalTitle && !serverTitle) {
            onRefreshSessions?.();
          }
          setRenameTarget(null);
          showToast(t('console.sessionMeta.renamed'));
        })
        .catch((cause: unknown) => {
          setError(messageOf(cause, t('console.sessionMeta.updateError')));
        })
        .finally(() => {
          setBusy(false);
        });
    },
    [onRefreshSessions, patchLocalSessionMeta, setError, showToast, t],
  );

  const onToggleUnread = useCallback(
    (hostId: string, target: SessionSummary, nextUnread: boolean) => {
      const identity = sessionStateIdentity(hostId, target);
      const readThroughAt = nextUnread
        ? undefined
        : Math.max(target.updatedAt ?? 0, Date.now());
      if (!nextUnread) {
        markReadSession(sessionKey(hostId, target.id));
      }
      void api
        .updateSessionState({
          ...identity,
          markedUnread: nextUnread,
          ...(readThroughAt !== undefined ? { readThroughAt } : {}),
        })
        .then((result) => {
          invalidateSessionIndexCache();
          patchLocalSessionMeta(hostId, target.id, (entry) => ({
            ...entry,
            markedUnread: result.markedUnread,
            unread: result.markedUnread,
          }));
          showToast(
            result.markedUnread
              ? t('console.sessionMeta.markedUnread')
              : t('console.sessionMeta.markedRead'),
          );
        })
        .catch((cause: unknown) => {
          setError(messageOf(cause, t('console.sessionMeta.updateError')));
        });
    },
    [markReadSession, patchLocalSessionMeta, setError, showToast, t],
  );

  const onTogglePin = useCallback(
    (hostId: string, target: SessionSummary, nextPinned: boolean) => {
      const identity = sessionStateIdentity(hostId, target);
      patchLocalSessionMeta(hostId, target.id, (entry) => ({ ...entry, pinned: nextPinned }));
      void api
        .updateSessionState({ ...identity, pinned: nextPinned })
        .then((result) => {
          invalidateSessionIndexCache();
          const savedPin = result.pinned ?? nextPinned;
          patchLocalSessionMeta(hostId, target.id, (entry) => ({ ...entry, pinned: savedPin }));
          showToast(savedPin ? t('session.marks.pinnedToast') : t('session.marks.unpinnedToast'));
        })
        .catch((cause: unknown) => {
          patchLocalSessionMeta(hostId, target.id, (entry) => ({ ...entry, pinned: !nextPinned }));
          setError(messageOf(cause, t('console.sessionMeta.updateError')));
        });
    },
    [patchLocalSessionMeta, setError, showToast, t],
  );

  const onManageTags = useCallback(
    (hostId: string, target: SessionSummary) => {
      setRenameTarget(null);
      setTagsTarget({ hostId, session: target });
    },
    [],
  );

  const onSubmitTags = useCallback(
    (hostId: string, target: SessionSummary, tags: string[]) => {
      const identity = sessionStateIdentity(hostId, target);
      setBusy(true);
      void api
        .updateSessionState({
          ...identity,
          tags,
        })
        .then((result) => {
          invalidateSessionIndexCache();
          patchLocalSessionMeta(hostId, target.id, (entry) => ({
            ...entry,
            tags: result.tags,
          }));
          setTagsTarget(null);
          showToast(t('console.sessionMeta.tagsSaved'));
        })
        .catch((cause: unknown) => {
          setError(messageOf(cause, t('console.sessionMeta.updateError')));
        })
        .finally(() => {
          setBusy(false);
        });
    },
    [patchLocalSessionMeta, setError, showToast, t],
  );

  const onForkSession = useCallback(
    (hostId: string, target: SessionSummary) => {
      const identity = sessionStateIdentity(hostId, target);
      setForkDialog({
        kind: 'create',
        hostId,
        source: {
          ...target,
          provider: identity.provider,
          hostId,
          nativeId: identity.nativeId,
        },
      });
    },
    [setForkDialog],
  );

  const onToggleArchive = useCallback(
    async (hostId: string, target: SessionSummary, archived: boolean) => {
      const ok = await toggleSessionArchive(hostId, target, archived);
      if (ok === false) return;
      invalidateSessionIndexCache();
      showToast(
        archived
          ? t('console.sessionMeta.archivedToast')
          : t('console.sessionMeta.unarchivedToast'),
        {
          undoLabel: t('console.sessionMeta.undo'),
          onUndo: () => {
            void toggleSessionArchive(
              hostId,
              { ...target, archived },
              !archived,
            );
          },
        },
      );
    },
    [showToast, t, toggleSessionArchive],
  );

  const handlers: SessionContextMenuHandlers = {
    onOpenSession,
    onOpenSessionInSplit: canSplit && openSecondaryTab ? onOpenSessionInSplit : undefined,
    onOpenSessionInNewWindow,
    onCopyDeepLink,
    onRenameSession,
    onAutoNameSession,
    onToggleUnread,
    onTogglePin,
    onManageTags,
    onForkSession,
    onToggleArchive,
  };

  // Active-session global shortcuts (Ctrl+Shift+L, Ctrl+Shift+B, F2) when not typing in inputs/modals.
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;
  const activeRef = useRef({ selectedHostId, selectedSessionId, session, unread, modalOpen });
  activeRef.current = { selectedHostId, selectedSessionId, session, unread, modalOpen };

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onKeyDown = (event: KeyboardEvent) => {
      const current = activeRef.current;
      if (current.modalOpen || renameTarget || tagsTarget) return;
      if (!current.selectedHostId || !current.session) return;
      const action = resolveSessionKeyboardAction(event, {
        allowSingleKey: false,
        modalOpen: current.modalOpen,
      });
      if (!action || action === 'split') return;
      const key = sessionKey(current.selectedHostId, current.session.id);
      const isUnread =
        current.session.markedUnread === true || current.unread.has(key);
      const handled = dispatchSessionKeyboardAction(
        action,
        current.selectedHostId,
        current.session,
        isUnread,
        handlersRef.current,
      );
      if (handled) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    const onForkEvent = (event: Event) => {
      const detail = (event as CustomEvent<ForkSessionEventDetail>).detail;
      const current = activeRef.current;
      const targetHostId = detail?.hostId || current.selectedHostId;
      const targetSession = detail?.session || current.session;
      if (!targetHostId || !targetSession) return;
      handlersRef.current.onForkSession?.(targetHostId, targetSession);
    };
    const onAutoNamed = (event: Event) => {
      const detail = (event as CustomEvent<{ hostId?: string; sessionId?: string; title?: string }>).detail;
      if (!detail?.hostId || !detail?.sessionId || !detail?.title) return;
      invalidateSessionIndexCache();
      patchLocalSessionMeta(detail.hostId, detail.sessionId, (entry) =>
        applySessionRenameResult(entry, detail.title!, t('console.title.untitledSession'), detail.title!),
      );
    };
    window.addEventListener(SOVREL_FORK_SESSION_EVENT, onForkEvent);
    window.addEventListener('sovrel:session-auto-named', onAutoNamed);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener(SOVREL_FORK_SESSION_EVENT, onForkEvent);
      window.removeEventListener('sovrel:session-auto-named', onAutoNamed);
    };
  }, [renameTarget, tagsTarget]);

  return {
    handlers,
    renameTarget,
    tagsTarget,
    busy,
    toast,
    metaModalOpen: Boolean(renameTarget || tagsTarget),
    closeRename: () => setRenameTarget(null),
    closeTags: () => setTagsTarget(null),
    dismissToast,
    onSubmitRename,
    onSubmitTags,
  };
}
