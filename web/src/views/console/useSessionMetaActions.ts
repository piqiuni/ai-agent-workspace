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
  dispatchSessionKeyboardAction,
  resolveSessionKeyboardAction,
  type SessionContextMenuHandlers,
} from '../../lib/sessionContextMenu';
import { canonicalAgentTabId } from '../../lib/workspaceTabs';
import type {
  SessionMetaTarget,
  SessionMetaToast,
} from '../../components/SessionMetaDialogs';
import type { ConsoleDialogsController } from './useConsoleDialogs';
import { messageOf, sessionKey } from './sessionEvents';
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
  ) => void;
  markReadSession: (key: string) => void;
  setSessionsByHost: Dispatch<SetStateAction<Map<string, SessionSummary[]>>>;
  setKnownSessionsByHost: Dispatch<SetStateAction<Map<string, SessionSummary[]>>>;
  setSession: Dispatch<SetStateAction<SessionSummary | null>>;
  setForkDialog: ConsoleDialogsController['setForkDialog'];
  setError: Dispatch<SetStateAction<string>>;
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

  const onCopyDeepLink = useCallback(
    (_hostId: string, target: SessionSummary) => {
      const link = buildSessionDeepLink(target);
      void desktopBridge
        .copyText(link.url)
        .then(() => {
          showToast(t(link.copiedKey));
        })
        .catch(() => {
          showToast(t(link.copiedKey));
        });
    },
    [showToast, t],
  );

  const onRenameSession = useCallback(
    (hostId: string, target: SessionSummary) => {
      setTagsTarget(null);
      setRenameTarget({ hostId, session: target });
    },
    [],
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
          patchLocalSessionMeta(hostId, target.id, (entry) => ({
            ...entry,
            customTitle: result.customTitle,
            title: result.customTitle || entry.title,
          }));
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
    [patchLocalSessionMeta, setError, showToast, t],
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
    (hostId: string, target: SessionSummary, archived: boolean) => {
      toggleSessionArchive(hostId, target, archived);
      showToast(
        archived
          ? t('console.sessionMeta.archivedToast')
          : t('console.sessionMeta.unarchivedToast'),
        {
          undoLabel: t('console.sessionMeta.undo'),
          onUndo: () => {
            toggleSessionArchive(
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
    onCopyDeepLink,
    onRenameSession,
    onToggleUnread,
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
    return () => window.removeEventListener('keydown', onKeyDown);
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
