import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { SquareTerminal, Trash2, X } from 'lucide-react';
import { sshCodexTerminalNotice } from '../lib/providerCapability';
import type { TerminalDraftHandoff } from '../lib/terminalHandoff';
import { IconButton, Spinner } from './ui';
import { useT } from '../i18n/store';

const CodexTuiTerminal = lazy(() =>
  import('./CodexTuiTerminal').then((module) => ({ default: module.CodexTuiTerminal })),
);

const ShellPtyTerminal = lazy(() =>
  import('./ShellPtyTerminal').then((module) => ({ default: module.ShellPtyTerminal })),
);

export interface TerminalSurfaceVisibility {
  active: boolean;
  closing: boolean;
  documentHidden: boolean;
  ancestorHidden: boolean;
}

/**
 * Pure visibility predicate controlling whether xterm's Canvas/WebGL buffer
 * should remain mounted. Unmounting while hidden or closing immediately frees
 * xterm's renderer/GPU buffers without terminating backend PTY sessions.
 */
export function shouldMountTerminalSurface({
  active,
  closing,
  documentHidden,
  ancestorHidden,
}: TerminalSurfaceVisibility): boolean {
  return active && !closing && !documentHidden && !ancestorHidden;
}

function isKeepAliveAncestorHidden(node: HTMLElement | null): boolean {
  if (!node) return false;
  const host = node.closest('[data-sessions-keepalive="true"]') as HTMLElement | null;
  if (!host) return false;
  return host.hidden || host.classList.contains('is-hidden');
}

export function TerminalPanel({
  hostId,
  sessionId,
  cwd,
  hostKind,
  provider = 'codex',
  active = true,
  handoff,
  onHandoffPasted,
  onClose,
}: {
  hostId: string | null;
  sessionId: string | null;
  cwd: string | null;
  hostKind: string | null;
  provider?: 'codex' | 'claude-code' | 'agy';
  /** Set to false to immediately unmount and release xterm buffers while panel is hidden. */
  active?: boolean;
  handoff?: TerminalDraftHandoff | null;
  onHandoffPasted?: () => void;
  onClose: () => void;
}) {
  const { t } = useT();
  const rootRef = useRef<HTMLElement | null>(null);
  const [clearToken, setClearToken] = useState(0);
  const [closing, setClosing] = useState(false);
  const [documentHidden, setDocumentHidden] = useState(
    () => typeof document !== 'undefined' && Boolean(document.hidden),
  );
  const [ancestorHidden, setAncestorHidden] = useState(false);
  const [mode, setMode] = useState<'commands' | 'codex'>(
    provider === 'claude-code' ? 'codex' : 'commands',
  );
  const isAgy = provider === 'agy';
  const nativeMode = !isAgy && (provider === 'claude-code' || mode === 'codex');
  const scopeNotice = isAgy
    ? t('console.terminal.agyNotice')
    : sshCodexTerminalNotice(hostKind, provider, t);

  useEffect(() => {
    if (active) setClosing(false);
  }, [active]);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const syncVisibility = () => {
      setDocumentHidden(Boolean(document.hidden));
    };
    syncVisibility();
    document.addEventListener('visibilitychange', syncVisibility);
    return () => {
      document.removeEventListener('visibilitychange', syncVisibility);
    };
  }, []);

  useEffect(() => {
    const el = rootRef.current;
    if (!el || typeof MutationObserver === 'undefined') return;
    const host = el.closest('[data-sessions-keepalive="true"]') as HTMLElement | null;
    if (!host) return;
    const syncAncestor = () => {
      setAncestorHidden(isKeepAliveAncestorHidden(el));
    };
    syncAncestor();
    const observer = new MutationObserver(syncAncestor);
    observer.observe(host, {
      attributes: true,
      attributeFilter: ['hidden', 'class'],
    });
    return () => observer.disconnect();
  }, []);

  const handleClose = useCallback(() => {
    setClosing(true);
    onClose();
  }, [onClose]);

  const mountSurface = shouldMountTerminalSurface({
    active,
    closing,
    documentHidden,
    ancestorHidden,
  });

  if (!active || closing) {
    return null;
  }

  return (
    <aside
      ref={rootRef}
      className="artifact-panel terminal-panel"
      aria-label={t('console.terminal.title')}
      data-terminal-mounted={mountSurface ? 'true' : 'false'}
    >
      <header className="artifact-head">
        <div className="artifact-title">
          <SquareTerminal size={13} aria-hidden="true" />
          <span>{t('console.terminal.title')}</span>
        </div>
        <div className="terminal-actions">
          {provider === 'codex' ? (
            <div className="terminal-mode" role="tablist" aria-label={t('console.terminal.mode')}>
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'commands'}
                className={mode === 'commands' ? 'is-active' : ''}
                onClick={() => setMode('commands')}
              >
                {t('console.terminal.shell')}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'codex'}
                className={mode === 'codex' ? 'is-active' : ''}
                onClick={() => setMode('codex')}
              >
                {t('console.terminal.codexTui')}
              </button>
            </div>
          ) : isAgy ? (
            <span className="terminal-provider" data-terminal-provider="agy">
              {t('console.terminal.agyWorkspace')}
            </span>
          ) : (
            <span className="terminal-provider" data-terminal-provider="claude-code">
              {t('console.terminal.claudeTui')}
            </span>
          )}
          {!nativeMode && hostId ? (
            <IconButton
              icon={Trash2}
              label={t('console.terminal.clear')}
              onClick={() => setClearToken((current) => current + 1)}
            />
          ) : null}
          <IconButton icon={X} label={t('console.terminal.close')} onClick={handleClose} />
        </div>
      </header>

      {scopeNotice ? (
        <div className="codex-tui__notice" role="note">{scopeNotice}</div>
      ) : null}

      {!mountSurface ? null : nativeMode && hostId && sessionId ? (
        <Suspense
          fallback={
            <div className="codex-tui-loading">
              <Spinner /> {t('console.terminal.loading')}
            </div>
          }
        >
          <CodexTuiTerminal
            hostId={hostId}
            sessionId={sessionId}
            provider={provider === 'claude-code' ? 'claude-code' : 'codex'}
            handoff={handoff}
            onHandoffPasted={onHandoffPasted}
          />
        </Suspense>
      ) : hostId ? (
        <Suspense
          fallback={
            <div className="codex-tui-loading">
              <Spinner /> {t('console.terminal.loading')}
            </div>
          }
        >
          <ShellPtyTerminal
            hostId={hostId}
            sessionId={sessionId}
            cwd={cwd}
            hostKind={hostKind}
            clearToken={clearToken}
          />
        </Suspense>
      ) : (
        <div className="terminal-empty">{t('console.terminal.noWorkspace')}</div>
      )}
    </aside>
  );
}
