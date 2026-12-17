import * as React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, RefreshCw, X } from 'lucide-react';
import {
  api,
  type ApprovalDecision,
  type ApprovalEvent,
  type Host,
  type SessionSummary,
  type User,
} from '../lib/api';
import { resolveSessionStream, resolveEffectiveSessionProvider } from '../lib/sessionStream';
import { TranscriptStore } from '../lib/transcriptStore';
import { sessionInteractionMode } from '../lib/readonlySession';
import { desktopBridge } from '../lib/desktop';
import { AgentProviderBadge } from '../components/AgentProviderBadge';
import { Composer } from '../components/Composer';
import { Transcript } from '../components/Transcript';
import { WindowControls } from '../components/WindowControls';
import { IconButton } from '../components/ui';
import { ReadonlySessionBanner, ReadonlySessionFooter } from './console/ReadonlySessionFooter';
import { SessionOpenNotice } from './console/SessionOpenNotice';
import { useSessionActions } from './console/useSessionActions';
import { useSessionStream } from './console/useSessionStream';
import { useT } from '../i18n/store';

const noopMarkRead = () => {};
const noopPatch = () => {};

export function PopoutSessionView({
  user,
  hostId,
  sessionId,
}: {
  user: User;
  hostId: string;
  sessionId: string;
}) {
  const { t } = useT();
  const store = useRef(new TranscriptStore()).current;
  const [host, setHost] = useState<Host | null>(null);
  const [session, setSession] = useState<SessionSummary | null>(null);
  const [activeSessionId, setActiveSessionId] = useState(sessionId);
  const [, setRunningStarts] = useState<Map<string, number | null>>(() => new Map());
  const [error, setError] = useState('');
  const [streamRetryKey, setStreamRetryKey] = useState(0);
  const [hostRetryKey, setHostRetryKey] = useState(0);
  const [hostMissing, setHostMissing] = useState(false);

  useEffect(() => {
    setActiveSessionId(sessionId);
    setSession(null);
    setError('');
    setHostMissing(false);
  }, [hostId, sessionId]);

  useEffect(() => {
    let active = true;
    void api
      .hosts()
      .then(({ hosts }) => {
        if (!active) return;
        const found = hosts.find((entry) => entry.id === hostId) ?? null;
        setHost(found);
        if (found) {
          setHostMissing(false);
          setError('');
        } else {
          setHostMissing(true);
          setError(t('popout.error.hostNotFound', { hostId }));
        }
      })
      .catch(() => {
        /* Host label is best-effort metadata; transcript still loads by hostId. */
      });
    return () => {
      active = false;
    };
  }, [hostId, hostRetryKey, t]);

  const tabSessionsByHost = useMemo(() => {
    const map = new Map<string, SessionSummary[]>();
    if (session) map.set(hostId, [session]);
    return map;
  }, [hostId, session]);

  const effectiveProvider = resolveEffectiveSessionProvider({
    sessionId: activeSessionId,
    provider: session?.provider,
  });
  const selectedClaude = effectiveProvider === 'claude-code';
  const streamRef = useMemo(
    () =>
      resolveSessionStream({
        hostId,
        sessionId: activeSessionId,
        provider: effectiveProvider,
        surface: 'agent',
      }),
    [hostId, activeSessionId, effectiveProvider],
  );

  const sessionStream = useSessionStream({
    store,
    streamRef,
    tabSessionsByHost,
    selectedHostId: hostId,
    selectedClaude,
    streamRetryKey,
    markReadSession: noopMarkRead,
    markIndexedSessionRead: noopPatch,
    patchSessionSummary: noopPatch,
    patchSessionStatus: noopPatch,
    patchSessionSwarmSummary: noopPatch,
    setSession,
    setRunningStarts,
    setError,
  });

  const {
    structure,
    approvals,
    acpUsage,
    sessionLoading,
    sessionOpen,
    hasServerOlder,
    loadingOlderHistory,
    loadFullHistory,
    removeApproval,
    setAcpConfigOptions,
  } = sessionStream;

  const { approvalBusyId, decideApproval } = useSessionActions({
    hostId,
    sessionId: activeSessionId,
    onApprovalResolved: removeApproval,
    onConfigOptions: setAcpConfigOptions,
    onError: setError,
  });

  const handleApprovalDecision = useCallback(
    (approval: ApprovalEvent, decision: ApprovalDecision) => {
      void decideApproval(approval, decision);
    },
    [decideApproval],
  );

  const displayTitle = session?.customTitle || session?.title || activeSessionId;
  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.title = `${displayTitle} — Sovrel`;
    }
  }, [displayTitle]);

  const interactionMode = sessionInteractionMode(activeSessionId, session);
  const readonlyMirror = interactionMode === 'paseo-mirror';
  const activeTurnId = structure.at(-1)?.id ?? null;
  const running = session?.status === 'running';
  const closeWindow = () => {
    void desktopBridge.window.close();
  };

  return (
    <div className="popout-shell" data-testid="popout-session-view">
      <header className="popout-shell__header" data-tauri-drag-region>
        <div className="popout-shell__identity" data-tauri-drag-region>
          <AgentProviderBadge provider={effectiveProvider} compact />
          {host ? <span className="popout-shell__host" title={host.name} data-tauri-drag-region>{host.name}</span> : null}
          <h1 className="popout-shell__title" title={displayTitle} data-tauri-drag-region>
            {displayTitle}
          </h1>
        </div>
        <div className="popout-shell__actions" data-tauri-drag-region="false">
          <IconButton
            icon={RefreshCw}
            label={t('common.contextMenu.refreshView')}
            onClick={() => setStreamRetryKey((k) => k + 1)}
          />
          <WindowControls />
        </div>
      </header>

      {error ? <div className="popout-shell__error" role="alert">{error}</div> : null}

      <main className="popout-shell__body">
        {hostMissing && structure.length === 0 ? (
          <div className="popout-shell__route-error">
            <section className="workbench-start session-open-state" role="alert">
              <p className="workbench-start__scope">
                <AlertCircle size={13} aria-hidden="true" />
                <span>{t('popout.error.hostNotFoundTitle')}</span>
              </p>
              <p className="workbench-start__detail">
                {t('popout.error.hostNotFound', { hostId })}
              </p>
              <div className="session-open-state__actions">
                <button
                  type="button"
                  className="button button--small button--accent"
                  onClick={() => {
                    setHostRetryKey((key) => key + 1);
                    setStreamRetryKey((key) => key + 1);
                  }}
                >
                  <RefreshCw size={12} aria-hidden="true" />
                  {t('popout.error.retry')}
                </button>
                <button
                  type="button"
                  className="button button--small button--ghost"
                  onClick={closeWindow}
                >
                  <X size={12} aria-hidden="true" />
                  {t('popout.error.close')}
                </button>
              </div>
            </section>
          </div>
        ) : sessionOpen.phase !== 'ready' && structure.length === 0 ? (
          <SessionOpenNotice
            progress={sessionOpen}
            onRetry={() => setStreamRetryKey((key) => key + 1)}
            onCancel={closeWindow}
          />
        ) : (
          <>
            {interactionMode ? (
              <ReadonlySessionBanner sessionId={activeSessionId} session={session} />
            ) : null}
            <Transcript
              hostId={hostId}
              sessionId={activeSessionId}
              structure={structure}
              store={store}
              approvals={approvals}
              approvalBusyId={approvalBusyId}
              onApprovalDecision={handleApprovalDecision}
              showActivity
              latestUsage={acpUsage}
              hasServerOlder={hasServerOlder}
              loadingOlderHistory={loadingOlderHistory}
              onLoadServerHistory={loadFullHistory}
            />
          </>
        )}

        {sessionOpen.phase === 'ready' && readonlyMirror ? (
          <ReadonlySessionFooter
            sessionId={activeSessionId}
            session={session}
            structure={structure}
            store={store}
            continueBusy={false}
            continueError=""
          />
        ) : sessionOpen.phase === 'ready' ? (
          <Composer
            userId={user.id}
            hostId={hostId}
            sessionId={activeSessionId}
            provider={effectiveProvider}
            running={running}
            activeTurnId={activeTurnId}
            sessionModel={session?.model ?? null}
            sessionEffort={session?.reasoningEffort ?? null}
            cwd={session?.cwd ?? null}
            onHandoffComplete={(result) => {
              setActiveSessionId(result.targetSessionId);
            }}
          />
        ) : null}
      </main>
    </div>
  );
}
