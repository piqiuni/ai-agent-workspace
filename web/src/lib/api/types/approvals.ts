import type { HostStatus } from './hosts';

export interface RequestsResponse {
  requests: PendingRequest[];
  connected: boolean;
  hostStatus: HostStatus;
  inventory?: RequestInventory;
}

export type UserInputFieldKind = 'confirm' | 'select' | 'multiselect' | 'text';

export interface UserInputOption {
  id: string;
  label: string;
  description: string | null;
}

export interface UserInputTextField {
  multiline: boolean;
  minLength: number;
  maxLength: number;
  placeholder: string | null;
  secret: boolean;
  valueType: 'string' | 'number';
  minimum: number | null;
  maximum: number | null;
}

export interface UserInputField {
  id: string;
  kind: UserInputFieldKind;
  label: string;
  description: string | null;
  required: boolean;
  options: UserInputOption[] | null;
  text: UserInputTextField | null;
  allowOther: boolean;
  defaultValue: boolean | string | string[] | number | null;
}

export interface UserInputRequest {
  schemaVersion: 1;
  requestId: string;
  hostId: string;
  sessionId: string;
  providerId: string;
  sourceMethod: 'item/tool/requestUserInput' | 'mcpServer/elicitation/request';
  kind: UserInputFieldKind | 'form';
  title: string;
  summary: string | null;
  fields: UserInputField[];
  required: boolean;
  createdAt: number;
  expiresAt: number | null;
  supported: boolean;
  unsupportedReason: string | null;
}

export interface UserInputFieldAnswer {
  confirmed?: boolean;
  selectedIds?: string[];
  text?: string;
}

export interface UserInputResponse {
  requestId: string;
  decision: 'submit' | 'cancel';
  answers: Record<string, UserInputFieldAnswer>;
}

export interface UserInputRequestsResponse {
  schemaVersion: 1;
  requests: UserInputRequest[];
  connected: boolean;
  hostStatus: HostStatus;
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
