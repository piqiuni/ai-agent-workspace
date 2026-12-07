import type { ProviderId } from './types';
import { jsonBody, request } from './core';

export interface TurnLinkRecord {
  id: string;
  groupId: string;
  seq: number;
  userId?: string;
  hostId: string;
  provider: ProviderId;
  sessionId: string;
  cwd: string | null;
  title: string | null;
  handoffSummary: string | null;
  createdAt: number;
}

export interface TurnLinksResponse {
  groupId: string | null;
  links: TurnLinkRecord[];
}

export interface CrossAgentHandoffInput {
  targetProvider: ProviderId;
  text: string;
  model?: string;
  effort?: string;
  mode?: string;
  permission?: string;
  cwd?: string;
}

export interface CrossAgentHandoffResponse {
  ok: boolean;
  groupId: string | null;
  targetSessionId: string;
  targetProvider: ProviderId;
  reused: boolean;
  handedOff: boolean;
  turnId?: string | null;
  handoffSummary?: string | null;
  cwd?: string | null;
  title?: string | null;
  links: TurnLinkRecord[];
}

export const handoffApi = {
  async turnLinks(hostId: string, sessionId: string): Promise<TurnLinksResponse> {
    return request<TurnLinksResponse>(
      `/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(sessionId)}/turn-links`,
    );
  },

  async handoffTurn(
    hostId: string,
    sessionId: string,
    input: CrossAgentHandoffInput,
  ): Promise<CrossAgentHandoffResponse> {
    return request<CrossAgentHandoffResponse>(
      `/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(sessionId)}/handoff`,
      jsonBody(input),
    );
  },
};
