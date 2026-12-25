import { useEffect, useRef, useState } from 'react';
import { FolderCheck, FolderOpen, RefreshCw } from 'lucide-react';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { ApiError, api } from '../lib/api';
import {
  shellTerminalApi,
  shellTerminalSocketUrl,
  type ShellTerminalContext,
} from '../lib/api/terminal';
import { terminalTheme } from '../lib/prefs';
import {
  isWorkspaceScopeError,
  localizedWorkspaceError,
} from '../lib/workspaceVerification';
import { Spinner } from './ui';
import { useT } from '../i18n/store';

interface ShellFrame {
  type?: string;
  terminalId?: string;
  cwd?: string;
  shell?: string;
  data?: string;
  code?: number;
  reason?: string;
}

interface UnverifiedRecovery {
  candidateCwd: string;
  canRegisterWorkspace: boolean;
  fallbackCwd: string | null;
}

function writePrompt(terminal: Terminal): void {
  terminal.write('\r\n$ ');
}

function redrawLine(terminal: Terminal, current: string, next: string): void {
  if (current.length > 0) {
    terminal.write(`\b \b`.repeat(current.length));
  }
  if (next.length > 0) {
    terminal.write(next);
  }
}

export function ShellPtyTerminal({
  hostId,
  sessionId,
  cwd,
  hostKind,
  clearToken,
}: {
  hostId: string;
  sessionId: string | null;
  cwd: string | null;
  hostKind: string | null;
  clearToken: number;
}) {
  const { t } = useT();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const terminalIdRef = useRef<string | null>(null);
  const [context, setContext] = useState<ShellTerminalContext | null>(null);
  const [selectedCwd, setSelectedCwd] = useState<string | null>(cwd);
  const [activeCwd, setActiveCwd] = useState<string | null>(cwd);
  const [shellName, setShellName] = useState('');
  const [starting, setStarting] = useState(true);
  const [connected, setConnected] = useState(false);
  const [notice, setNotice] = useState('');
  const [recovery, setRecovery] = useState<UnverifiedRecovery | null>(null);
  const [registering, setRegistering] = useState(false);
  const [reconnectSeq, setReconnectSeq] = useState(0);

  const usePtyShell = context ? context.shellSupported : hostKind === 'local';

  useEffect(() => {
    setSelectedCwd(cwd);
    setActiveCwd(cwd);
    setRecovery(null);
    setNotice('');
  }, [hostId, sessionId, cwd]);

  useEffect(() => {
    let cancelled = false;
    void shellTerminalApi.terminalContext(hostId).then(
      (result) => {
        if (cancelled) return;
        setContext(result);
      },
      () => {
        if (!cancelled) setContext(null);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [hostId, reconnectSeq]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let disposed = false;
    let socket: WebSocket | null = null;
    let resizeObserver: ResizeObserver | null = null;
    let inputSubscription: { dispose(): void } | null = null;
    const fit = new FitAddon();

    const terminal = new Terminal({
      allowProposedApi: false,
      convertEol: !usePtyShell,
      cursorBlink: true,
      fontFamily: 'var(--mono-font), Consolas, monospace',
      fontSize: 12,
      scrollback: 5000,
      theme: terminalTheme(),
    });
    terminal.loadAddon(fit);
    terminal.open(container);
    terminalRef.current = terminal;
    requestAnimationFrame(() => {
      if (!disposed) {
        fit.fit();
        terminal.focus();
      }
    });

    if (usePtyShell) {
      setStarting(true);
      setConnected(false);
      setNotice('');
      setRecovery(null);

      void shellTerminalApi
        .startShellTerminal(hostId, {
          sessionId,
          cwd: selectedCwd,
          cols: terminal.cols || 100,
          rows: terminal.rows || 28,
          fresh: reconnectSeq > 0,
        })
        .then(
          (started) => {
            if (disposed) return;
            terminalIdRef.current = started.terminalId;
            setActiveCwd(started.cwd);
            setShellName(started.shell);
            socket = new WebSocket(shellTerminalSocketUrl(hostId, started.terminalId));
            socketRef.current = socket;

            socket.addEventListener('open', () => {
              if (disposed) return;
              setStarting(false);
              setConnected(true);
              setNotice('');
              requestAnimationFrame(() => {
                fit.fit();
                socket?.send(
                  JSON.stringify({
                    type: 'resize',
                    cols: terminal.cols || 100,
                    rows: terminal.rows || 28,
                  }),
                );
                terminal.focus();
              });
            });

            socket.addEventListener('message', (event) => {
              let frame: ShellFrame;
              try {
                frame = JSON.parse(String(event.data)) as ShellFrame;
              } catch {
                return;
              }
              if (frame.type === 'ready') {
                if (frame.cwd) setActiveCwd(frame.cwd);
                if (frame.shell) setShellName(frame.shell);
              } else if (frame.type === 'output' && typeof frame.data === 'string') {
                terminal.write(frame.data);
              } else if (frame.type === 'exit') {
                setConnected(false);
                setNotice(t('console.terminal.exited', { code: frame.code ?? 0 }));
              } else if (frame.type === 'closing' && frame.reason) {
                setConnected(false);
                setNotice(frame.reason);
              }
            });

            socket.addEventListener('close', () => {
              if (disposed) return;
              setConnected(false);
            });

            socket.addEventListener('error', () => {
              if (!disposed) setNotice(t('console.terminal.connectFailed'));
            });

            inputSubscription = terminal.onData((data) => {
              if (!socket || socket.readyState !== WebSocket.OPEN) return;
              socket.send(JSON.stringify({ type: 'input', data }));
            });

            resizeObserver = new ResizeObserver(() => {
              fit.fit();
              if (socket && socket.readyState === WebSocket.OPEN) {
                socket.send(
                  JSON.stringify({
                    type: 'resize',
                    cols: terminal.cols || 100,
                    rows: terminal.rows || 28,
                  }),
                );
              }
            });
            resizeObserver.observe(container);
          },
          (error: unknown) => {
            if (disposed) return;
            setStarting(false);
            setConnected(false);
            if (
              error instanceof ApiError
              && String(error.payload?.code ?? error.code ?? '') === 'path_unverified'
            ) {
              const payload = error.payload ?? {};
              const candidate =
                typeof payload.candidateCwd === 'string' && payload.candidateCwd
                  ? payload.candidateCwd
                  : selectedCwd ?? '';
              const fallback =
                typeof payload.fallbackCwd === 'string' && payload.fallbackCwd
                  ? payload.fallbackCwd
                  : context?.defaultCwd ?? null;
              if (candidate) {
                setRecovery({
                  candidateCwd: candidate,
                  canRegisterWorkspace: Boolean(payload.canRegisterWorkspace),
                  fallbackCwd: fallback,
                });
                return;
              }
            }
            setNotice(
              isWorkspaceScopeError(error)
                ? localizedWorkspaceError(error, t, 'console.terminal.connectFailed')
                : error instanceof ApiError || error instanceof Error
                  ? error.message
                  : t('console.terminal.connectFailed'),
            );
          },
        );
    } else {
      // Direct-input xterm canvas over api.exec for SSH/Agent/WS hosts.
      setStarting(false);
      setConnected(Boolean(sessionId));
      setShellName('exec');
      let lineBuffer = '';
      let runningCommand = false;
      const history: string[] = [];
      let historyIndex = -1;

      terminal.writeln(t('console.terminal.directHint'));
      terminal.write('$ ');

      const runBuffer = async (rawCommand: string) => {
        const trimmed = rawCommand.trim();
        if (!trimmed || !sessionId) {
          writePrompt(terminal);
          return;
        }
        history.push(trimmed);
        historyIndex = history.length;
        runningCommand = true;
        terminal.write('\r\n');
        try {
          const result = await api.exec(hostId, sessionId, trimmed, selectedCwd);
          if (disposed) return;
          if (result.cwd) setActiveCwd(result.cwd);
          if (result.stdout) terminal.write(result.stdout);
          if (result.stderr) terminal.write(result.stderr);
          if (!result.ok) {
            terminal.write(
              `\r\n[${t('console.terminal.exit', { code: result.exitCode })}]`,
            );
          }
        } catch (cause) {
          if (disposed) return;
          if (
            cause instanceof ApiError
            && String(cause.payload?.code ?? cause.code ?? '') === 'path_unverified'
            && selectedCwd
          ) {
            setRecovery({
              candidateCwd: selectedCwd,
              canRegisterWorkspace: hostKind === 'local',
              fallbackCwd: context?.defaultCwd ?? null,
            });
          }
          const message = isWorkspaceScopeError(cause)
            ? localizedWorkspaceError(cause, t, 'console.terminal.connectFailed')
            : cause instanceof ApiError || cause instanceof Error
              ? cause.message
              : t('console.terminal.connectFailed');
          terminal.write(`\r\n${message}`);
        } finally {
          runningCommand = false;
          if (!disposed) writePrompt(terminal);
        }
      };

      inputSubscription = terminal.onData((data) => {
        if (data === '\u0003') {
          terminal.write('^C');
          lineBuffer = '';
          historyIndex = history.length;
          if (!runningCommand) writePrompt(terminal);
          return;
        }
        if (data === '\u000c') {
          terminal.clear();
          terminal.write(`$ ${lineBuffer}`);
          return;
        }
        if (runningCommand) return;

        if (data === '\r' || data === '\n') {
          const command = lineBuffer;
          lineBuffer = '';
          void runBuffer(command);
          return;
        }
        if (data === '\u007f' || data === '\b') {
          if (lineBuffer.length > 0) {
            lineBuffer = lineBuffer.slice(0, -1);
            terminal.write('\b \b');
          }
          return;
        }
        if (data === '\u001b[A') {
          if (history.length > 0) {
            historyIndex = Math.max(0, historyIndex - 1);
            const next = history[historyIndex] ?? '';
            redrawLine(terminal, lineBuffer, next);
            lineBuffer = next;
          }
          return;
        }
        if (data === '\u001b[B') {
          if (history.length > 0) {
            historyIndex = Math.min(history.length, historyIndex + 1);
            const next = historyIndex < history.length ? history[historyIndex] ?? '' : '';
            redrawLine(terminal, lineBuffer, next);
            lineBuffer = next;
          }
          return;
        }
        if (data.startsWith('\u001b')) return;

        const clean = data.replace(/\r?\n/g, ' ');
        if (clean) {
          lineBuffer += clean;
          terminal.write(clean);
        }
      });

      resizeObserver = new ResizeObserver(() => {
        fit.fit();
      });
      resizeObserver.observe(container);
    }

    return () => {
      disposed = true;
      resizeObserver?.disconnect();
      inputSubscription?.dispose();
      socket?.close();
      if (socketRef.current === socket) socketRef.current = null;
      terminal.dispose();
      if (terminalRef.current === terminal) terminalRef.current = null;
    };
  }, [hostId, sessionId, selectedCwd, usePtyShell, reconnectSeq, hostKind]);

  useEffect(() => {
    if (clearToken === 0) return;
    const terminal = terminalRef.current;
    if (terminal) {
      terminal.clear();
      terminal.focus();
    }
    const socket = socketRef.current;
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: 'clear' }));
    }
  }, [clearToken]);

  useEffect(() => {
    const onThemeChange = () => {
      const terminal = terminalRef.current;
      if (terminal) terminal.options.theme = terminalTheme();
    };
    window.addEventListener('codex:themechange', onThemeChange);
    return () => window.removeEventListener('codex:themechange', onThemeChange);
  }, []);

  const handleRegisterAndOpen = async () => {
    if (!recovery?.candidateCwd || registering) return;
    setRegistering(true);
    setNotice('');
    try {
      const result = await shellTerminalApi.registerTerminalWorkspace(hostId, recovery.candidateCwd);
      setRecovery(null);
      setSelectedCwd(result.cwd);
      setActiveCwd(result.cwd);
      setReconnectSeq((current) => current + 1);
    } catch (error) {
      setNotice(
        error instanceof ApiError || error instanceof Error
          ? error.message
          : t('console.terminal.registerFailed'),
      );
    } finally {
      setRegistering(false);
    }
  };

  const handleOpenFallback = () => {
    if (!recovery?.fallbackCwd) return;
    setRecovery(null);
    setNotice('');
    setSelectedCwd(recovery.fallbackCwd);
    setActiveCwd(recovery.fallbackCwd);
    setReconnectSeq((current) => current + 1);
  };

  const handleReconnect = () => {
    const existingId = terminalIdRef.current;
    if (existingId && usePtyShell) {
      void shellTerminalApi.stopShellTerminal(hostId, existingId).catch(() => undefined);
      terminalIdRef.current = null;
    }
    setReconnectSeq((current) => current + 1);
  };

  const workspaceChoices = context?.verifiedWorkspaces ?? [];
  const hasChoices = workspaceChoices.length > 0 || Boolean(context?.homePath);
  const displayCwd = activeCwd ?? selectedCwd ?? context?.defaultCwd ?? null;

  return (
    <div className="shell-terminal">
      <div className="shell-terminal__bar">
        {hasChoices ? (
          <select
            className="shell-terminal__select"
            aria-label={t('console.terminal.workspaceSelect')}
            value={displayCwd ?? ''}
            onChange={(event) => {
              const next = event.target.value || null;
              setRecovery(null);
              setSelectedCwd(next);
              setActiveCwd(next);
            }}
          >
            {displayCwd
              && !workspaceChoices.some((item) => item.root === displayCwd)
              && context?.homePath !== displayCwd ? (
                <option value={displayCwd}>{displayCwd}</option>
              ) : null}
            {workspaceChoices.map((item) => (
              <option key={item.workspaceId} value={item.root}>
                {item.root}
              </option>
            ))}
            {context?.homePath
              && !workspaceChoices.some((item) => item.root === context.homePath) ? (
                <option value={context.homePath}>
                  {t('console.terminal.homeOption')} ({context.homePath})
                </option>
              ) : null}
          </select>
        ) : (
          <span className="shell-terminal__cwd" title={displayCwd ?? undefined}>
            {displayCwd ?? t('console.terminal.noWorkspace')}
          </span>
        )}
        <div className="shell-terminal__meta">
          <span className={`shell-terminal__status${connected ? ' is-connected' : ''}`}>
            {starting ? <Spinner size={10} /> : null}
            {starting
              ? t('console.terminal.connecting')
              : connected
                ? shellName || t('console.terminal.connected')
                : t('console.terminal.disconnected')}
          </span>
          {usePtyShell && !starting && !connected && !recovery ? (
            <button
              type="button"
              className="button button--small button--ghost shell-terminal__reconnect"
              onClick={handleReconnect}
            >
              <RefreshCw size={11} aria-hidden="true" />
              {t('console.terminal.reconnect')}
            </button>
          ) : null}
        </div>
      </div>

      {recovery ? (
        <div className="shell-terminal__recovery" role="alert">
          <div className="shell-terminal__recovery-text">
            <strong>{t('console.terminal.unverifiedTitle')}</strong>
            <span>
              {t('console.terminal.unverifiedDetail', { path: recovery.candidateCwd })}
            </span>
          </div>
          <div className="shell-terminal__recovery-actions">
            {recovery.canRegisterWorkspace ? (
              <button
                type="button"
                className="button button--small button--accent"
                disabled={registering}
                onClick={() => void handleRegisterAndOpen()}
              >
                {registering ? <Spinner size={11} /> : <FolderCheck size={12} aria-hidden="true" />}
                {registering
                  ? t('console.terminal.registering')
                  : t('console.terminal.registerAndOpen')}
              </button>
            ) : null}
            {!recovery.canRegisterWorkspace ? (
              <button
                type="button"
                className="button button--small button--accent"
                disabled={registering}
                onClick={handleReconnect}
              >
                <RefreshCw size={12} aria-hidden="true" />
                {t('common.workspacePreview.retryVerify')}
              </button>
            ) : null}
            {recovery.fallbackCwd ? (
              <button
                type="button"
                className="button button--small button--ghost"
                disabled={registering}
                onClick={handleOpenFallback}
              >
                <FolderOpen size={12} aria-hidden="true" />
                {t('console.terminal.openFallback')}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      <div
        className="shell-terminal__screen"
        ref={containerRef}
        role="region"
        aria-label={t('console.terminal.canvasLabel')}
        onMouseDown={() => terminalRef.current?.focus()}
      />

      {notice ? (
        <div className="codex-tui__notice" role="status">
          {notice}
        </div>
      ) : null}
    </div>
  );
}
