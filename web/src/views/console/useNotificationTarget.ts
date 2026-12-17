import { useEffect, useRef, useState } from 'react';
import { api } from '../../lib/api';
import { desktopBridge, type NotificationTarget } from '../../lib/desktop';
import {
  isValidNotificationTarget,
  notificationTargetExpired,
} from '../../lib/notifications';
import { useT } from '../../i18n/store';

const BROWSER_TARGET_EVENT = 'sovrel:browser-notification-target';

interface NotificationTargetOptions {
  selectSession: (hostId: string, sessionId: string) => void;
  openInbox: () => void;
  onError: (message: string) => void;
}

function targetKey(target: NotificationTarget): string {
  return `${target.kind}:${target.hostId}:${target.sessionId}:${target.requestId ?? target.turnId ?? ''}`;
}

/**
 * Resolves a toast click only after re-reading the current Host/session. A
 * missing target opens the Approval Inbox instead of guessing a destination.
 */
export function useNotificationTarget({
  selectSession,
  openInbox,
  onError,
}: NotificationTargetOptions): NotificationTarget | null {
  const { t } = useT();
  const [activeTarget, setActiveTarget] = useState<NotificationTarget | null>(null);
  const handledKey = useRef<string | null>(null);
  const options = useRef({ selectSession, openInbox, onError, t });
  options.current = { selectSession, openInbox, onError, t };

  useEffect(() => {
    let closed = false;
    let unsubscribe: (() => void) | null = null;

    const fallback = (message: string) => {
      setActiveTarget(null);
      options.current.openInbox();
      options.current.onError(message);
    };

    const handle = async (value: unknown) => {
      if (closed || !isValidNotificationTarget(value)) return;
      const target = value as NotificationTarget;
      const key = targetKey(target);
      if (key === handledKey.current) return;
      handledKey.current = key;
      if (desktopBridge.hasNativeShell) {
        // A live event also leaves the command-readable pending copy behind.
        void desktopBridge.notifications.consumeTarget();
      }
      if (notificationTargetExpired(target)) {
        fallback(options.current.t('console.notification.targetExpired'));
        return;
      }
      try {
        const hosts = (await api.hosts()).hosts;
        const host = hosts.find((entry) => entry.id === target.hostId);
        if (!host || host.enabled === false) {
          fallback(options.current.t('console.notification.targetExpired'));
          return;
        }
        if (host.status !== 'online') {
          fallback(options.current.t('console.notification.hostUnavailable'));
          return;
        }
        if (target.kind === 'approval') {
          const requests = await api.requests(host.id);
          const pending = requests.requests.some(
            (request) =>
              String(request.id) === target.requestId &&
              (request.params as { threadId?: unknown } | null)?.threadId ===
                target.sessionId,
          );
          if (!pending || !requests.connected) {
            fallback(options.current.t('console.notification.requestGone'));
            return;
          }
        } else {
          await api.session(host.id, target.sessionId, {
            turns: 1,
            fresh: false,
            timeoutMs: 8_000,
          });
        }
        setActiveTarget(target);
        options.current.selectSession(target.hostId, target.sessionId);
      } catch {
        fallback(options.current.t('console.notification.targetExpired'));
      }
    };

    const onBrowserTarget = (event: Event) => {
      void handle((event as CustomEvent<NotificationTarget>).detail);
    };
    window.addEventListener(BROWSER_TARGET_EVENT, onBrowserTarget);

    if (desktopBridge.hasNativeShell) {
      void desktopBridge
        .notifications.serveTarget((target) => void handle(target))
        .then((unlisten) => {
          if (closed) unlisten();
          else unsubscribe = unlisten;
        });
      void desktopBridge.notifications.consumeTarget().then((target) => {
        if (target) void handle(target);
      });
    }

    return () => {
      closed = true;
      unsubscribe?.();
      window.removeEventListener(BROWSER_TARGET_EVENT, onBrowserTarget);
    };
  }, []);

  return activeTarget;
}
