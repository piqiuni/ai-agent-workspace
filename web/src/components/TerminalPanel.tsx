import { lazy, Suspense, useState } from 'react';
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

export function TerminalPanel({
  hostId,
  sessionId,
  cwd,
  hostKind,
  provider = 'codex',
  handoff,
  onHandoffPasted,
  onClose,
}: {
  hostId: string | null;
  sessionId: string | null;
  cwd: string | null;
  hostKind: string | null;
  provider?: 'codex' | 'claude-code';
  handoff?: TerminalDraftHandoff | null;
  onHandoffPasted?: () => void;
  onClose: () => void;
}) {
  const { t } = useT();
  const [clearToken, setClearToken] = useState(0);
  const [mode, setMode] = useState<'commands' | 'codex'>(
    provider === 'claude-code' ? 'codex' : 'commands',
  );
  const nativeMode = provider === 'claude-code' || mode === 'codex';
  const scopeNotice = sshCodexTerminalNotice(hostKind, provider, t);

  return (
    <aside className="artifact-panel terminal-panel" aria-label={t('console.terminal.title')}>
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
          ) : (
            <span className="terminal-provider">{t('console.terminal.claudeTui')}</span>
          )}
          {!nativeMode && hostId ? (
            <IconButton
              icon={Trash2}
              label={t('console.terminal.clear')}
              onClick={() => setClearToken((current) => current + 1)}
            />
          ) : null}
          <IconButton icon={X} label={t('console.terminal.close')} onClick={onClose} />
        </div>
      </header>

      {scopeNotice ? (
        <div className="codex-tui__notice" role="note">{scopeNotice}</div>
      ) : null}

      {nativeMode && hostId && sessionId ? (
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
            provider={provider}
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
