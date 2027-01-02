import type {
  AgentMessageEventRow,
  AgentMessageRow,
} from "../db/agentMessages.js";
import type { ProviderId } from "../contracts.js";
import {
  AGENT_MESSAGE_CHANNEL,
  type AgentMessageEvent,
  type AgentMessageRecord,
} from "./contracts.js";

export function presentAgentMessage(row: AgentMessageRow): AgentMessageRecord {
  return {
    channel: AGENT_MESSAGE_CHANNEL,
    identity: {
      userId: row.userId,
      messageId: row.messageId,
      hostId: row.hostId,
      providerId: row.providerId as ProviderId,
      providerInstanceId: row.providerInstanceId,
      sessionId: row.sessionId,
      agentGeneration: row.agentGeneration,
    },
    mode: row.mode,
    receipt: {
      state: row.receiptState,
      connectionEpoch: row.connectionEpoch,
      acceptedAt: row.acceptedAt,
      queuedAt: row.queuedAt,
      dispatchedAt: row.dispatchedAt,
      deliveredAt: row.deliveredAt,
      steeredAt: row.steeredAt,
      interruptedAt: row.interruptedAt,
      outcomeUnknownAt: row.outcomeUnknownAt,
    },
    settlement: {
      state: row.settlementState,
      turnId: row.turnId,
      settledAt: row.settledAt,
      finalActivity: row.finalActivity,
    },
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function presentAgentMessageEvent(
  row: AgentMessageEventRow,
): AgentMessageEvent {
  return {
    eventId: row.eventId,
    messageId: row.messageId,
    hostId: row.hostId,
    providerId: row.providerId as ProviderId,
    providerInstanceId: row.providerInstanceId,
    sessionId: row.sessionId,
    turnId: row.turnId,
    agentGeneration: row.agentGeneration,
    connectionEpoch: row.connectionEpoch,
    sequence: row.sequence,
    observedAtClientMs: row.observedAtClientMs,
    type: row.type,
    receiptState: row.receiptState,
    settlementState: row.settlementState,
    finalActivity: row.finalActivity,
  };
}
