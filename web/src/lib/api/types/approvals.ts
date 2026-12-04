import type { HostStatus } from './hosts';

export interface RequestsResponse {
  requests: PendingRequest[];
  connected: boolean;
  hostStatus: HostStatus;
  inventory?: RequestInventory;
}

export interface RequestInventoryItem {
  id: string;
  method: string;
  category: string;
  threadId: string | null;
  at: number | null;
}

export interface RequestInventory {
  total: number;
  byCategory: Record<string, number>;
  byMethod: Record<string, number>;
  items: RequestInventoryItem[];
}

export interface ApprovalEvent {
  approvalId: string;
  kind: string;
  params: unknown;
}

export interface PendingRequest {
  id: number | string;
  method: string;
  params: unknown;
  at?: number;
}

export type ApprovalDecision =
  | 'approved'
  | 'approved_for_session'
  | 'denied'
  | 'abort';
