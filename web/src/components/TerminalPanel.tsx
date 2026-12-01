import { lazy, Suspense, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Play, SquareTerminal, Trash2, X } from 'lucide-react';
import { api, ApiError, type ExecResult } from '../lib/api';
import { sshCodexTerminalNotice } from '../lib/providerCapability';
import { IconButton, Spinner } from './ui';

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
  onClose,
}: {
  hostId: string | null;
  sessionId: string | null;
  cwd: string | null;
  hostKind: string | null;
  provider?: 'codex' | 'claude-code';
  onClose: () => void;
}) {
  const [command, setCommand] = useState('');
  const [entries, setEntries] = useState<TerminalEntry[]>([]);
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<'commands' | 'codex'>(
    provider === 'claude-code' ? 'codex' : 'commands',
  );
  const logRef = useRef<HTMLDivElement | null>(null);
  const followBottom = useRef(true);
  const nativeMode = provider === 'claude-code' || mode === 'codex';
  const scopeNotice = sshCodexTerminalNotice(hostKind, provider);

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
            ? { ...item, error: cause instanceof ApiError || cause instanceof Error ? cause.message : 'Command failed' }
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
    <aside className="artifact-panel terminal-panel" aria-label="Terminal">
      <header className="artifact-head">
        <div className="artifact-title">
          <SquareTerminal size={13} aria-hidden="true" />
          <span>Terminal</span>
          {mode === 'commands' && entries.length > 0
            ? <span className="artifact-count">{entries.length}</span>
            : null}
        </div>
        <div className="terminal-actions">
          {provider === 'codex' ? (
            <div className="terminal-mode" role="tablist" aria-label="Terminal mode">
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'commands'}
                className={mode === 'commands' ? 'is-active' : ''}
                onClick={() => setMode('commands')}
              >
                Commands
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'codex'}
                className={mode === 'codex' ? 'is-active' : ''}
                onClick={() => setMode('codex')}
              >
                Codex TUI
              </button>
            </div>
          ) : (
            <span className="terminal-provider">Claude TUI</span>
          )}
          {entries.length > 0 ? (
            <IconButton
              icon={Trash2}
              label="Clear terminal"
              onClick={() => setEntries([])}
            />
          ) : null}
          <IconButton icon={X} label="Close terminal" onClick={onClose} />
        </div>
      </header>

      {scopeNotice ? (
        <div className="codex-tui__notice" role="note">{scopeNotice}</div>
      ) : null}

      {nativeMode && hostId && sessionId ? (
        <Suspense fallback={<div className="codex-tui-loading"><Spinner /> Loading terminal</div>}>
          <CodexTuiTerminal hostId={hostId} sessionId={sessionId} provider={provider} />
        </Suspense>
      ) : (
        <>
          <div className="terminal-cwd" title={cwd ?? undefined}>
            <span>{cwd ?? 'No workspace'}</span>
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
                Commands run inside the session workspace
              </div>
            ) : (
              entries.map((entry) => (
                <section className="terminal-entry" key={entry.id}>
                  <div className="terminal-entry-head">
                    <code className="terminal-command">{entry.command}</code>
                    {entry.result ? (
                      <>
                        <span className={`chip chip--${entry.result.ok ? 'ok' : 'bad'}`}>
                          exit {entry.result.exitCode}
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
                    <div className="terminal-empty">No output</div>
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
              placeholder="Run a command"
              aria-label="Terminal command"
              disabled={!hostId || !sessionId}
              onChange={(event) => setCommand(event.target.value)}
              onKeyDown={onKeyDown}
            />
            <IconButton
              icon={Play}
              label="Run command"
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
