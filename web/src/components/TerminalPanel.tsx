import { lazy, Suspense, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Play, SquareTerminal, Trash2, X } from 'lucide-react';
import { api, ApiError, type ExecResult } from '../lib/api';
import { sshCodexTerminalNotice } from '../lib/providerCapability';
import type { TerminalDraftHandoff } from '../lib/terminalHandoff';
import { IconButton, Spinner } from './ui';
import { useT } from '../i18n/store';

const CodexTuiTerminal = lazy(() =>
  import('./CodexTuiTerminal').then((module) => ({ default: module.CodexTuiTerminal })),
);

interface TerminalEntry {
  id: string;
  command: string;
  result: ExecResult | null;
  error: string;
}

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
  const [command, setCommand] = useState('');
  const [entries, setEntries] = useState<TerminalEntry[]>([]);
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<'commands' | 'codex'>(
    provider === 'claude-code' ? 'codex' : 'commands',
  );
  const logRef = useRef<HTMLDivElement | null>(null);
  const followBottom = useRef(true);
  const nativeMode = provider === 'claude-code' || mode === 'codex';
  const scopeNotice = sshCodexTerminalNotice(hostKind, provider, t);

  useEffect(() => {
    const node = logRef.current;
    if (node && followBottom.current) node.scrollTop = node.scrollHeight;
  }, [entries]);

  const run = async () => {
    if (!hostId || !sessionId || busy || !command.trim()) return;
    const entry: TerminalEntry = {
      id: `exec-${Date.now()}-${entries.length}`,
      command: command.trim(),
      result: null,
      error: '',
    };
    setEntries((current) => [...current, entry]);
    setBusy(true);
    setCommand('');
    try {
      const result = await api.exec(hostId, sessionId, entry.command, cwd);
      setEntries((current) =>
        current.map((item) => (item.id === entry.id ? { ...item, result } : item)),
      );
    } catch (cause) {
      setEntries((current) =>
        current.map((item) =>
          item.id === entry.id
            ? {
                ...item,
                error:
                  cause instanceof ApiError || cause instanceof Error
                    ? cause.message
                    : t('composer.error.commandFailed'),
              }
            : item,
        ),
      );
    } finally {
      setBusy(false);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void run();
    }
  };

  return (
    <aside className="artifact-panel terminal-panel" aria-label={t('console.terminal.title')}>
      <header className="artifact-head">
        <div className="artifact-title">
          <SquareTerminal size={13} aria-hidden="true" />
          <span>{t('console.terminal.title')}</span>
          {mode === 'commands' && entries.length > 0
            ? <span className="artifact-count">{entries.length}</span>
            : null}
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
                {t('console.terminal.commands')}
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
          {entries.length > 0 ? (
            <IconButton
              icon={Trash2}
              label={t('console.terminal.clear')}
              onClick={() => setEntries([])}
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
      ) : (
        <>
          <div className="terminal-cwd" title={cwd ?? undefined}>
            <span>{cwd ?? t('console.terminal.noWorkspace')}</span>
          </div>
          <div
            className="terminal-log"
            ref={logRef}
            onScroll={() => {
              const node = logRef.current;
              if (!node) return;
              followBottom.current =
                node.scrollHeight - node.scrollTop - node.clientHeight < 80;
            }}
          >
            {entries.length === 0 ? (
              <div className="terminal-empty">
                {t('console.terminal.empty')}
              </div>
            ) : (
              entries.map((entry) => (
                <section className="terminal-entry" key={entry.id}>
                  <div className="terminal-entry-head">
                    <code className="terminal-command">{entry.command}</code>
                    {entry.result ? (
                      <>
                        <span className={`chip chip--${entry.result.ok ? 'ok' : 'bad'}`}>
                          {t('console.terminal.exit', { code: entry.result.exitCode })}
                        </span>
                        <span className="terminal-duration">{entry.result.durationMs}ms</span>
                      </>
                    ) : busy ? (
                      <Spinner size={11} />
                    ) : null}
                  </div>
                  {entry.error ? (
                    <div className="terminal-error">{entry.error}</div>
                  ) : null}
                  {entry.result?.stdout ? (
                    <pre className="terminal-output">{entry.result.stdout}</pre>
                  ) : null}
                  {entry.result?.stderr ? (
                    <pre className="terminal-output terminal-output--err">
                      {entry.result.stderr}
                    </pre>
                  ) : null}
                  {entry.result && !entry.result.stdout && !entry.result.stderr ? (
                    <div className="terminal-empty">{t('console.terminal.noOutput')}</div>
                  ) : null}
                </section>
              ))
            )}
          </div>

          <div className="terminal-input-row">
            <span className="terminal-prompt" aria-hidden="true">$</span>
            <input
              className="terminal-input"
              value={command}
              placeholder={t('console.terminal.placeholder')}
              aria-label={t('console.terminal.inputLabel')}
              disabled={!hostId || !sessionId}
              onChange={(event) => setCommand(event.target.value)}
              onKeyDown={onKeyDown}
            />
            <IconButton
              icon={Play}
              label={t('console.terminal.run')}
              variant="accent"
              disabled={busy || !command.trim()}
              onClick={() => void run()}
            />
          </div>
        </>
      )}
    </aside>
  );
}
