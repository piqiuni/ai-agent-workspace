import { useEffect, useRef, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { ApiError, api, codexTerminalSocketUrl } from '../lib/api';
import { terminalTheme } from '../lib/prefs';
import { terminalPasteFrame, type TerminalDraftHandoff } from '../lib/terminalHandoff';
import { IconButton, Spinner } from './ui';
import { useT } from '../i18n/store';

type TerminalFrame = {
  type?: string;
  id?: string;
  data?: string;
  error?: string;
  code?: string;
  operationId?: string;
};

export function CodexTuiTerminal({
  hostId,
  sessionId,
  provider = 'codex',
  handoff,
  onHandoffPasted,
}: {
  hostId: string;
  sessionId: string;
  provider?: 'codex' | 'claude-code';
  handoff?: TerminalDraftHandoff | null;
  onHandoffPasted?: () => void;
}) {
  const { t } = useT();
  const isClaude = provider === 'claude-code';
  const providerLabel = isClaude ? 'Claude' : 'Codex';
  const containerRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const pendingInputs = useRef(new Set<string>());
  const queuedHandoffs = useRef(new Set<string>());
  const handoffInputId = useRef<string | null>(null);
  const [starting, setStarting] = useState(true);
  const [connected, setConnected] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [notice, setNotice] = useState('');
  const [unknownOperationId, setUnknownOperationId] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let disposed = false;
    setStarting(true);
    let socket: WebSocket | null = null;
    let terminal: Terminal | null = null;
    let inputSubscription: { dispose(): void } | null = null;
    let resizeObserver: ResizeObserver | null = null;
    const fit = new FitAddon();

    terminal = new Terminal({
      allowProposedApi: false,
      convertEol: false,
      cursorBlink: true,
      fontFamily: 'var(--mono-font), Consolas, monospace',
      fontSize: 12,
      scrollback: 4000,
      theme: terminalTheme(),
    });
    terminal.loadAddon(fit);
    terminal.open(container);
    terminalRef.current = terminal;

    const start = isClaude
      ? api.startClaudeTerminal(hostId, sessionId)
      : api.startCodexTerminal(hostId, sessionId);
    void start.then(
      ({ terminalId }) => {
        if (disposed) return;
        socket = new WebSocket(codexTerminalSocketUrl(hostId, sessionId, terminalId));
        socketRef.current = socket;
        socket.addEventListener('open', () => {
          if (disposed) return;
          setStarting(false);
          setConnected(true);
          setNotice('');
          requestAnimationFrame(() => {
            fit.fit();
            socket?.send(JSON.stringify({
              type: 'resize',
              cols: terminal?.cols ?? 100,
              rows: terminal?.rows ?? 30,
            }));
            terminal?.focus();
          });
        });
        socket.addEventListener('message', (event) => {
          let frame: TerminalFrame;
          try {
            frame = JSON.parse(String(event.data)) as TerminalFrame;
          } catch {
            return;
          }
          if (frame.type === 'output' && typeof frame.data === 'string') {
            terminal?.write(frame.data);
          } else if (frame.type === 'input-ack') {
            const id = String(frame.id ?? '');
            pendingInputs.current.delete(id);
            if (handoffInputId.current === id) {
              handoffInputId.current = null;
              setNotice(t('console.tui.handoffPasted'));
              onHandoffPasted?.();
            }
          } else if (frame.type === 'input-error') {
            const id = String(frame.id ?? '');
            pendingInputs.current.delete(id);
            if (handoffInputId.current === id) handoffInputId.current = null;
            if (frame.code === 'operation_outcome_unknown' && frame.operationId) {
              setUnknownOperationId(frame.operationId);
            }
            setNotice(
              frame.operationId
                ? `${frame.error ?? 'Input result unknown'} (${frame.operationId})`
                : frame.error ?? 'Terminal input failed',
            );
          } else if (frame.type === 'exit') {
            setNotice(`${providerLabel} terminal exited`);
          } else if (frame.type === 'closing') {
            setNotice(frame.error ?? 'Input control returned to chat');
          }
        });
        socket.addEventListener('close', () => {
          if (disposed) return;
          setConnected(false);
          if (pendingInputs.current.size > 0) {
            setNotice('Connection lost with input awaiting acknowledgement. Do not resend it.');
          } else {
            setNotice('Terminal disconnected. Reopen to attach again.');
          }
        });
        socket.addEventListener('error', () => {
          if (!disposed) setNotice(`Could not connect to the ${providerLabel} terminal`);
        });

        inputSubscription = terminal?.onData((data) => {
          if (!socket || socket.readyState !== WebSocket.OPEN) {
            setNotice('Terminal is disconnected. Input was not sent.');
            return;
          }
          const id = globalThis.crypto.randomUUID();
          pendingInputs.current.add(id);
          socket.send(JSON.stringify({ type: 'input', id, data }));
        }) ?? null;
        resizeObserver = new ResizeObserver(() => {
          if (!socket || socket.readyState !== WebSocket.OPEN) return;
          fit.fit();
          socket.send(JSON.stringify({
            type: 'resize',
            cols: terminal?.cols ?? 100,
            rows: terminal?.rows ?? 30,
          }));
        });
        resizeObserver.observe(container);
      },
      (error: unknown) => {
        if (disposed) return;
        setStarting(false);
        if (error instanceof ApiError && error.code === 'operation_outcome_unknown') {
          setUnknownOperationId(error.operationId);
        }
        setNotice(
          error instanceof ApiError || error instanceof Error
            ? error.message
            : `Could not start ${providerLabel} terminal`,
        );
      },
    );

    return () => {
      disposed = true;
      resizeObserver?.disconnect();
      inputSubscription?.dispose();
      socket?.close();
      if (socketRef.current === socket) socketRef.current = null;
      terminal?.dispose();
      if (terminalRef.current === terminal) terminalRef.current = null;
    };
  }, [hostId, sessionId, retry, isClaude, providerLabel]);

  // A handoff is queued only after the existing terminal socket is connected.
  // Bracketed paste keeps embedded newlines in the editor and never presses
  // Enter; the user reviews and submits the draft in the Provider TUI.
  useEffect(() => {
    const socket = socketRef.current;
    if (
      !connected ||
      !handoff ||
      !socket ||
      socket.readyState !== WebSocket.OPEN ||
      queuedHandoffs.current.has(handoff.id)
    ) {
      return;
    }
    queuedHandoffs.current.add(handoff.id);
    const id = globalThis.crypto.randomUUID();
    pendingInputs.current.add(id);
    handoffInputId.current = id;
    setNotice(t('console.tui.handoffQueued'));
    socket.send(JSON.stringify({
      type: 'input',
      id,
      data: terminalPasteFrame(handoff.text),
    }));
  }, [connected, handoff?.id]);

  // Theme switches repaint the existing terminal; they never restart the PTY
  // or WebSocket effect above.
  useEffect(() => {
    const onThemeChange = () => {
      const terminal = terminalRef.current;
      if (terminal) terminal.options.theme = terminalTheme();
    };
    window.addEventListener('codex:themechange', onThemeChange);
    return () => window.removeEventListener('codex:themechange', onThemeChange);
  }, []);

  const reconcileInput = async () => {
    if (!unknownOperationId || stopping) return;
    const confirmed = window.confirm(
      `Codex may already have received input operation ${unknownOperationId}. ` +
      'Do not resend it. Inspect the Codex TUI and confirm its state is understood before continuing. ' +
      'The Gateway will only clear the block if Codex is online, idle, has no pending approval, and has no queued input. Continue?',
    );
    if (!confirmed) return;
    setStopping(true);
    setNotice('Checking the live Codex state...');
    try {
      await api.reconcileCodexInput(hostId, sessionId, unknownOperationId);
      setUnknownOperationId(null);
      setNotice('Input control is unblocked. The previous input was not replayed.');
      setRetry((current) => current + 1);
    } catch (error) {
      setNotice(error instanceof ApiError || error instanceof Error
        ? error.message
        : 'Could not reconcile the unknown input');
    } finally {
      setStopping(false);
    }
  };

  const returnControl = async () => {
    if (stopping) return;
    setStopping(true);
    setNotice('');
    try {
      if (isClaude) await api.stopClaudeTerminal(hostId, sessionId);
      else await api.stopCodexTerminal(hostId, sessionId);
      setNotice(isClaude ? 'Claude terminal closed' : 'Input control returned to chat');
      socketRef.current?.close();
    } catch (error) {
      setNotice(error instanceof ApiError || error instanceof Error ? error.message : 'Could not return input control');
    } finally {
      setStopping(false);
    }
  };

  return (
    <div className="codex-tui">
      <div className="codex-tui__toolbar">
        <span className={`codex-tui__status${connected ? ' is-connected' : ''}`}>
          {starting ? <Spinner size={11} /> : null}
          {starting ? 'Starting' : connected ? 'Connected' : 'Disconnected'}
        </span>
        <button
          type="button"
          className="button button--small button--ghost"
          disabled={starting || stopping}
          onClick={() => void returnControl()}
        >
          {stopping ? <Spinner size={11} /> : <ArrowLeft size={13} aria-hidden="true" />}
          {isClaude ? t('console.tui.closeTerminal') : t('console.tui.returnToChat')}
        </button>
      </div>
      <div className="codex-tui__screen" ref={containerRef} />
      {notice ? <div className="codex-tui__notice" role="status">{notice}</div> : null}
      {unknownOperationId && !isClaude ? (
        <div className="codex-tui__reconcile" role="alert">
          <div>
            <strong>{t('console.tui.inputUnknown')}</strong>
            <span>{t('console.tui.operationHint', { id: unknownOperationId })}</span>
          </div>
          <button
            type="button"
            className="button button--small button--ghost"
            disabled={stopping}
            onClick={() => void reconcileInput()}
          >
            {stopping ? <Spinner size={11} /> : null}
            {t('console.tui.confirmReviewed')}
          </button>
        </div>
      ) : null}
    </div>
  );
}
