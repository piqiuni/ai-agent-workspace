import { useEffect, useRef, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { ApiError, api, codexTerminalSocketUrl } from '../lib/api';
import { IconButton, Spinner } from './ui';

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
}: {
  hostId: string;
  sessionId: string;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const pendingInputs = useRef(new Set<string>());
  const [starting, setStarting] = useState(true);
  const [connected, setConnected] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [notice, setNotice] = useState('');

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let disposed = false;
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
      theme: {
        background: '#111111',
        foreground: '#d7d7d7',
        cursor: '#d7d7d7',
        selectionBackground: '#36516b',
      },
    });
    terminal.loadAddon(fit);
    terminal.open(container);
    terminalRef.current = terminal;

    void api.startCodexTerminal(hostId, sessionId).then(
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
            pendingInputs.current.delete(String(frame.id ?? ''));
          } else if (frame.type === 'input-error') {
            pendingInputs.current.delete(String(frame.id ?? ''));
            setNotice(
              frame.operationId
                ? `${frame.error ?? 'Input result unknown'} (${frame.operationId})`
                : frame.error ?? 'Terminal input failed',
            );
          } else if (frame.type === 'exit') {
            setNotice('Codex terminal exited');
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
          if (!disposed) setNotice('Could not connect to the Codex terminal');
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
        setNotice(error instanceof ApiError || error instanceof Error ? error.message : 'Could not start Codex terminal');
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
  }, [hostId, sessionId]);

  const returnControl = async () => {
    if (stopping) return;
    setStopping(true);
    setNotice('');
    try {
      await api.stopCodexTerminal(hostId, sessionId);
      setNotice('Input control returned to chat');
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
          Return control to chat
        </button>
      </div>
      <div className="codex-tui__screen" ref={containerRef} />
      {notice ? <div className="codex-tui__notice" role="status">{notice}</div> : null}
    </div>
  );
}
