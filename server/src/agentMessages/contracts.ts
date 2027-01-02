import type { ProviderId } from "../contracts.js";

export const AGENT_MESSAGE_MODES = ["queue", "steer", "interrupt"] as const;
export type AgentMessageMode = (typeof AGENT_MESSAGE_MODES)[number];

export const AGENT_MESSAGE_RECEIPT_STATES = [
  "accepted",
  "queued",
  "dispatched",
  "delivered",
  "steered",
  "interrupted",
  "outcome_unknown",
] as const;
export type AgentMessageReceiptState =
  (typeof AGENT_MESSAGE_RECEIPT_STATES)[number];

export const AGENT_TURN_SETTLEMENT_STATES = [
  "completed",
  "failed",
  "canceled",
  "outcome_unknown",
] as const;
export type AgentTurnSettlementState =
  (typeof AGENT_TURN_SETTLEMENT_STATES)[number];

export const AGENT_MESSAGE_EVENT_TYPES = [
  "message.accepted",
  "dispatch.queued",
  "dispatch.dispatched",
  "dispatch.steered",
  "dispatch.interrupted",
  "delivery.delivered",
  "message.outcome_unknown",
  "settlement.completed",
  "settlement.failed",
  "settlement.canceled",
  "settlement.outcome_unknown",
  "activity.final",
] as const;
export type AgentMessageEventType =
  (typeof AGENT_MESSAGE_EVENT_TYPES)[number];

export const AGENT_MESSAGE_CHANNEL = "live-agent-message" as const;
export const AGENT_CONTEXT_MENTION_CHANNEL = "read-only-context" as const;
export const AGENT_MESSAGE_MAX_TEXT_BYTES = 64 * 1024;
export const AGENT_MESSAGE_MAX_EVENTS = 200;
export const AGENT_MESSAGE_MAX_FINAL_ACTIVITY_BYTES = 64 * 1024;

export interface AgentMessageTargetIdentity {
  userId: string;
  hostId: string;
  providerId: ProviderId;
  providerInstanceId: string;
  sessionId: string;
  agentGeneration: string;
}

export interface AgentMessageIdentity extends AgentMessageTargetIdentity {
  messageId: string;
}

export interface AgentMessageTargetCandidate {
  identity: AgentMessageTargetIdentity;
  title: string;
  status: string;
  hostName: string;
  channel: typeof AGENT_MESSAGE_CHANNEL;
}

export interface ResolvedAgentMessageTarget {
  identity: AgentMessageTargetIdentity;
  title: string;
  status: string;
  hostName: string;
  nativeId: string;
  cwd: string | null;
}

export interface AgentMessageTargetsResponse {
  channel: typeof AGENT_MESSAGE_CHANNEL;
  readOnlyContextMention: {
    channel: typeof AGENT_CONTEXT_MENTION_CHANNEL;
    syntax: "@host:<name>";
    readOnly: true;
  };
  targets: AgentMessageTargetCandidate[];
  warnings: string[];
  nextCursor: null;
}

export interface AgentMessageDeliveryReceipt {
  state: AgentMessageReceiptState;
  connectionEpoch: string | null;
  acceptedAt: number;
  queuedAt: number | null;
  dispatchedAt: number | null;
  deliveredAt: number | null;
  steeredAt: number | null;
  interruptedAt: number | null;
  outcomeUnknownAt: number | null;
}

export interface AgentMessageFinalActivity {
  state: "pending" | "unavailable" | "available";
  turnId: string | null;
  text: string | null;
  truncated: boolean;
  observedAtClientMs: number;
}

export interface AgentTurnSettlement {
  state: AgentTurnSettlementState | null;
  turnId: string | null;
  settledAt: number | null;
  finalActivity: AgentMessageFinalActivity | null;
}

export interface AgentMessageRecord {
  channel: typeof AGENT_MESSAGE_CHANNEL;
  identity: AgentMessageIdentity;
  mode: AgentMessageMode;
  receipt: AgentMessageDeliveryReceipt;
  settlement: AgentTurnSettlement;
  createdAt: number;
  updatedAt: number;
}

export interface AgentMessageEvent {
  eventId: string;
  messageId: string;
  hostId: string;
  providerId: ProviderId;
  providerInstanceId: string;
  sessionId: string;
  turnId: string | null;
  agentGeneration: string;
  connectionEpoch: string | null;
  sequence: number;
  observedAtClientMs: number;
  type: AgentMessageEventType;
  receiptState: AgentMessageReceiptState;
  settlementState: AgentTurnSettlementState | null;
  finalActivity: AgentMessageFinalActivity | null;
}

export interface AgentMessageEventsResponse {
  channel: typeof AGENT_MESSAGE_CHANNEL;
  message: AgentMessageRecord;
  events: AgentMessageEvent[];
  nextCursor: number;
  connectionEpoch: string | null;
  terminal: boolean;
}

export class AgentMessageError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "AgentMessageError";
  }

  toHttpBody(): {
    error: string;
    code: string;
    channel: typeof AGENT_MESSAGE_CHANNEL;
  } {
    return { error: this.message, code: this.code, channel: AGENT_MESSAGE_CHANNEL };
  }
}

export function agentMessageEventId(messageId: string, sequence: number): string {
  // The durable uniqueness boundary is (user_id, event_id). Client-provided
  // message UUIDs therefore cannot collide across authenticated owners.
  return `agent-message:v1:${messageId}:${sequence}`;
}

export function parseAgentMessageCursor(
  raw: string | number | null | undefined,
): number | null {
  const value = typeof raw === "number" ? raw : Number(String(raw ?? "0"));
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function isTerminalAgentMessage(record: AgentMessageRecord): boolean {
  if (record.receipt.state === "outcome_unknown") return true;
  if (record.settlement.state === null) return false;
  return record.settlement.finalActivity?.state !== "pending";
}
