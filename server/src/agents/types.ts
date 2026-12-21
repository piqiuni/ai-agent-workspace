import type { WebSocket } from "ws";
import type { HostEvent } from "../rpc/host-connection.js";
import type { HostPlatform } from "../contracts.js";

export const AGENT_LINK_TIMEOUT_MS = 45_000;
export const AGENT_REQUEST_HISTORY_LIMIT = 2_000;
export const AGENT_PENDING_PER_HOST_LIMIT = 256;
export const AGENT_PENDING_TOTAL_LIMIT = 1_024;
export const AGENT_PENDING_SINGLE_LIMIT = 256;

export interface AgentHostInfo {
  alias: string;
  label?: string;
  codexHome?: string;
  version?: string;
  platform?: HostPlatform;
  state?: "online" | "offline" | "starting";
  error?: string;
  providers?: string[];
  requestScope?: "connection";
}

export interface AgentSession {
  agentId: string;
  userId: string;
  socket: WebSocket | null;
  outbox: Record<string, unknown>[];
  hosts: Map<string, AgentHostInfo>;
  pending: Map<string, Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>>;
  tailPending: Map<number, { resolve: (value: string) => void; reject: (error: Error) => void }>;
  execPending: Map<number, {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    cancelAck?: (
      terminated: boolean,
      reason: string | null,
      processHandle: string | null,
    ) => void;
  }>;
  servicePending: Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>;
  queuePending: Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>;
  agyPending: Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>;
  agyListeners: Map<string, Set<(conversationId: string, event: Record<string, unknown>) => void>>;
  listeners: Map<string, Set<(event: HostEvent) => void>>;
  closeListeners: Set<() => void>;
  seenServerRequests: Set<string>;
  connectedAt: number;
  lastFrameAt: number;
  agentInstanceId: string | null;
  quarantined: boolean;
  quarantineReason: string | null;
  capacityQuarantineId: string | null;
}
