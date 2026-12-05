import type {
  ExecResult,
} from './types';
import { hubUrl, request, jsonBody } from './core';

export interface ShellTerminalContext {
  hostId: string;
  hostKind: string;
  shellSupported: boolean;
  defaultCwd: string | null;
  homePath: string | null;
  verifiedWorkspaces: Array<{ workspaceId: string; root: string }>;
}

export interface ShellTerminalStartResult {
  terminalId: string;
  cwd: string;
  shell: string;
  running: boolean;
}

export interface TerminalRegisterWorkspaceResult {
  workspace: { id: string; hostId: string; cwd: string };
  verification: {
    id: string;
    state: string;
    hostRoot: string | null;
    verifiedAt: number | null;
  };
  cwd: string;
}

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

export function shellTerminalSocketUrl(hostId: string, terminalId: string): string {
  const path =
    `/hosts/${encodeURIComponent(hostId)}/terminal/shell/socket` +
    `?terminalId=${encodeURIComponent(terminalId)}`;
  const url = new URL(hubUrl(path), window.location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}

export const shellTerminalApi = {
  async terminalContext(hostId: string): Promise<ShellTerminalContext> {
    return request<ShellTerminalContext>(
      `/hosts/${encodeURIComponent(hostId)}/terminal/context`,
    );
  },

  async startShellTerminal(
    hostId: string,
    options: {
      sessionId?: string | null;
      cwd?: string | null;
      workspaceId?: string | null;
      cols?: number;
      rows?: number;
      fresh?: boolean;
    } = {},
  ): Promise<ShellTerminalStartResult> {
    return request<ShellTerminalStartResult>(
      `/hosts/${encodeURIComponent(hostId)}/terminal/shell`,
      jsonBody(options),
    );
  },

  async stopShellTerminal(hostId: string, terminalId: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(
      `/hosts/${encodeURIComponent(hostId)}/terminal/shell/${encodeURIComponent(terminalId)}`,
      { method: 'DELETE' },
    );
  },

  async registerTerminalWorkspace(
    hostId: string,
    cwd: string,
  ): Promise<TerminalRegisterWorkspaceResult> {
    return request<TerminalRegisterWorkspaceResult>(
      `/hosts/${encodeURIComponent(hostId)}/terminal/register-workspace`,
      jsonBody({ cwd }),
    );
  },
};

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
