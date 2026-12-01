import type {
  ExecResult,
} from './types';
import { hubUrl, request, jsonBody } from './core';

export function codexTerminalSocketUrl(
  hostId: string,
  sessionId: string,
  terminalId: string,
): string {
  const path =
    `/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(sessionId)}/terminal/socket` +
    `?terminalId=${encodeURIComponent(terminalId)}`;
  const url = new URL(hubUrl(path), window.location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}

export const terminalApi = {
  async exec(
    hostId: string,
    sessionId: string,
    command: string,
    cwd?: string | null,
  ): Promise<ExecResult> {
    return request<ExecResult>(
      `/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(sessionId)}/exec`,
      jsonBody({ command, cwd }),
    );
  },

  async reconcileCodexInput(
    hostId: string,
    sessionId: string,
    operationId: string,
  ): Promise<{ ok: boolean; state: 'ready' }> {
    return request<{ ok: boolean; state: 'ready' }>(
      `/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(sessionId)}/input-control/reconcile`,
      jsonBody({ operationId, confirmPossibleDelivery: true }),
    );
  },

  async startCodexTerminal(
    hostId: string,
    sessionId: string,
  ): Promise<{ terminalId: string; cwd: string; running: boolean }> {
    return request<{ terminalId: string; cwd: string; running: boolean }>(
      `/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(sessionId)}/terminal`,
      jsonBody({}),
    );
  },

  async stopCodexTerminal(hostId: string, sessionId: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(
      `/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(sessionId)}/terminal`,
      { method: 'DELETE' },
    );
  },

  async startClaudeTerminal(
    hostId: string,
    sessionId: string,
  ): Promise<{ terminalId: string; cwd: string; running: boolean }> {
    return request<{ terminalId: string; cwd: string; running: boolean }>(
      `/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(sessionId)}/terminal`,
      jsonBody({}),
    );
  },

  async stopClaudeTerminal(hostId: string, sessionId: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(
      `/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(sessionId)}/terminal`,
      { method: 'DELETE' },
    );
  },
};
