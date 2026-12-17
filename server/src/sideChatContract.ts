import type { ConversationForkKind, ProviderId } from "./contracts.js";

export const SIDE_CHAT_STORAGES = ["ephemeral", "persistent"] as const;
export type SideChatStorage = (typeof SIDE_CHAT_STORAGES)[number];
export type SideChatStatus = "creating" | "ready" | "failed" | "closed";
export type SideChatPermission = "readonly";

export interface ConversationSideChatBoundary {
  at: number;
  sourceTurnId: string | null;
  sourceItems: number;
  digest: string;
}

export interface ConversationSideChat {
  id: string;
  parentConversationId: string;
  childConversationId: string | null;
  providerId: ProviderId;
  hostId: string;
  workspaceId: string | null;
  forkKind: ConversationForkKind;
  storage: SideChatStorage;
  requestedStorage: SideChatStorage;
  storageDowngraded: boolean;
  boundary: ConversationSideChatBoundary;
  status: SideChatStatus;
  model: string | null;
  reasoningEffort: string | null;
  permission: SideChatPermission;
  parentStatus: string | null;
  childStatus: string | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
  closedAt: number | null;
}
