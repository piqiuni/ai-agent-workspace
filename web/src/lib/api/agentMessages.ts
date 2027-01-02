import { jsonBody, request } from './core';
import {
  beginSessionDispatch,
  cancelSessionDispatch,
} from '../sessionDispatch';

export type AgentMessageMode = 'queue' | 'steer' | 'interrupt';
export type AgentMessageReceiptState =
  | 'accepted'
  | 'queued'
  | 'dispatched'
  | 'delivered'
  | 'steered'
  | 'interrupted'
  | 'outcome_unknown';
export type AgentTurnSettlementState =
  | 'completed'
  | 'failed'
  | 'canceled'
  | 'outcome_unknown';

export interface AgentMessageTargetIdentity {
  userId: string;
  hostId: string;
  providerId: string;
  providerInstanceId: string;
  sessionId: string;
  agentGeneration: string;
}

export interface AgentMessageTargetCandidate {
  identity: AgentMessageTargetIdentity;
  title: string;
  status: string;
  hostName: string;
  channel: 'live-agent-message';
}

export interface AgentMessageTargetsResponse {
  channel: 'live-agent-message';
  readOnlyContextMention: {
    channel: 'read-only-context';
    syntax: '@host:<name>';
    readOnly: true;
  };
  targets: AgentMessageTargetCandidate[];
  warnings: string[];
  nextCursor: null;
}

export interface AgentMessageFinalActivity {
  state: 'pending' | 'unavailable' | 'available';
  turnId: string | null;
  text: string | null;
  truncated: boolean;
  observedAtClientMs: number;
}

export interface AgentMessageRecord {
  channel: 'live-agent-message';
  identity: AgentMessageTargetIdentity & { messageId: string };
  mode: AgentMessageMode;
  receipt: {
    state: AgentMessageReceiptState;
    connectionEpoch: string | null;
    acceptedAt: number;
    queuedAt: number | null;
    dispatchedAt: number | null;
    deliveredAt: number | null;
    steeredAt: number | null;
    interruptedAt: number | null;
    outcomeUnknownAt: number | null;
  };
  settlement: {
    state: AgentTurnSettlementState | null;
    turnId: string | null;
    settledAt: number | null;
    finalActivity: AgentMessageFinalActivity | null;
  };
  createdAt: number;
  updatedAt: number;
}

export interface AgentMessageEvent {
  eventId: string;
  messageId: string;
  hostId: string;
  providerId: string;
  providerInstanceId: string;
  sessionId: string;
  turnId: string | null;
  agentGeneration: string;
  connectionEpoch: string | null;
  sequence: number;
  observedAtClientMs: number;
  type: string;
  receiptState: AgentMessageReceiptState;
  settlementState: AgentTurnSettlementState | null;
  finalActivity: AgentMessageFinalActivity | null;
}

export interface AgentMessageEventsResponse {
  channel: 'live-agent-message';
  message: AgentMessageRecord;
  events: AgentMessageEvent[];
  nextCursor: number;
  connectionEpoch: string | null;
  terminal: boolean;
}

export interface SubmitAgentMessageInput {
  messageId: string;
  target: AgentMessageTargetIdentity;
  mode: AgentMessageMode;
  text: string;
  expectedTurnId?: string;
}

function streamUrl(
  messageId: string,
  options: { cursor?: number; connectionEpoch?: string | null } = {},
): string {
  const query = new URLSearchParams({ follow: '1' });
  if (options.cursor !== undefined) query.set('cursor', String(options.cursor));
  if (options.connectionEpoch) query.set('connectionEpoch', options.connectionEpoch);
  return `/api/agent-messages/${encodeURIComponent(messageId)}/events?${query}`;
}

export const agentMessagesApi = {
  targets(options: { hostId?: string; providerId?: string; fresh?: boolean } = {}) {
    const query = new URLSearchParams();
    if (options.hostId) query.set('hostId', options.hostId);
    if (options.providerId) query.set('providerId', options.providerId);
    if (options.fresh) query.set('fresh', '1');
    const suffix = query.size > 0 ? `?${query}` : '';
    return request<AgentMessageTargetsResponse>(`/agent-messages/targets${suffix}`);
  },

  list(options: { hostId?: string; limit?: number } = {}) {
    const query = new URLSearchParams();
    if (options.hostId) query.set('hostId', options.hostId);
    if (options.limit !== undefined) query.set('limit', String(options.limit));
    const suffix = query.size > 0 ? `?${query}` : '';
    return request<{ channel: 'live-agent-message'; messages: AgentMessageRecord[] }>(
      `/agent-messages${suffix}`,
    );
  },

  async send(input: SubmitAgentMessageInput) {
    const dispatch =
      input.mode === 'queue'
        ? beginSessionDispatch(input.target.hostId, input.target.sessionId)
        : null;
    try {
      return await request<{
        ok: true;
        channel: 'live-agent-message';
        replayed: boolean;
        message: AgentMessageRecord;
      }>('/agent-messages', {
        method: 'POST',
        ...jsonBody(input),
      });
    } catch (error) {
      cancelSessionDispatch(dispatch);
      throw error;
    }
  },

  get(messageId: string) {
    return request<{ channel: 'live-agent-message'; message: AgentMessageRecord }>(
      `/agent-messages/${encodeURIComponent(messageId)}`,
    );
  },

  events(
    messageId: string,
    options: { cursor?: number; connectionEpoch?: string | null } = {},
  ) {
    const query = new URLSearchParams();
    if (options.cursor !== undefined) query.set('cursor', String(options.cursor));
    if (options.connectionEpoch) query.set('connectionEpoch', options.connectionEpoch);
    const suffix = query.size > 0 ? `?${query}` : '';
    return request<AgentMessageEventsResponse>(
      `/agent-messages/${encodeURIComponent(messageId)}/events${suffix}`,
    );
  },

  streamUrl,
};
