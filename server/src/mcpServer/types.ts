import type { ProviderId } from "../contracts.js";

export const MCP_PROTOCOL_VERSION = "2025-03-26";
export const MCP_SUPPORTED_PROTOCOL_VERSIONS = [
  MCP_PROTOCOL_VERSION,
  "2024-11-05",
] as const;

export const EXTERNAL_MCP_SCOPES = [
  "hosts:read",
  "workspaces:read",
  "sessions:read",
  "sessions:write",
  "approvals:read",
] as const;

export type ExternalMcpScope = (typeof EXTERNAL_MCP_SCOPES)[number];

export const EXTERNAL_MCP_TOKEN_PREFIX = "svm_";
export const EXTERNAL_MCP_DISPLAY_PREFIX_LENGTH = 12;
export const EXTERNAL_MCP_MIN_TOKEN_LENGTH = 36;
export const EXTERNAL_MCP_MAX_TOKEN_LENGTH = 160;
export const EXTERNAL_MCP_MAX_TOKENS_PER_USER = 50;
export const EXTERNAL_MCP_MAX_EXPIRY_DAYS = 365;
export const EXTERNAL_MCP_MAX_BODY_BYTES = 256 * 1024;
export const EXTERNAL_MCP_MAX_OUTPUT_BYTES = 256 * 1024;
export const EXTERNAL_MCP_MAX_PROMPT_CHARS = 32 * 1024;
export const EXTERNAL_MCP_MAX_LIST_LIMIT = 100;
export const EXTERNAL_MCP_DEFAULT_LIST_LIMIT = 40;
export const EXTERNAL_MCP_MAX_TURNS = 80;
export const EXTERNAL_MCP_DEFAULT_TURNS = 20;
export const EXTERNAL_MCP_MAX_TEXT_CHARS = 8 * 1024;

export type ExternalMcpTokenStatus = "active" | "expired" | "revoked";

export interface ExternalMcpTokenView {
  id: string;
  name: string;
  prefix: string;
  scopes: ExternalMcpScope[];
  status: ExternalMcpTokenStatus;
  createdAt: number;
  lastUsedAt: number | null;
  expiresAt: number | null;
  revokedAt: number | null;
}

export interface VerifiedExternalMcpToken extends ExternalMcpTokenView {
  userId: string;
}

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcSuccessResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result: unknown;
}

export interface JsonRpcErrorResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  error: JsonRpcErrorObject;
}

export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;

export const JSON_RPC_ERRORS = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
  insufficientScope: -32003,
} as const;

export interface ExternalMcpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ExternalMcpToolCallResult {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface ExternalMcpHostRecord {
  id: string;
  name: string;
  kind: "local" | "ssh" | "ws" | "agent";
  enabled: boolean;
  status: string;
  hostReachable: boolean;
  cliStatus: string;
  providers: string[];
  platform: string | null;
  serverVersion: string | null;
  lastSeenAt: number | null;
  errorKind: string | null;
  error: string | null;
}

export interface ExternalMcpWorkspaceRecord {
  id: string;
  projectId: string | null;
  hostId: string;
  cwd: string;
  branch: string | null;
  kind: "checkout" | "worktree";
  parentWorkspaceId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ExternalMcpSessionSummaryRecord {
  id: string;
  provider: string;
  title: string;
  cwd: string | null;
  status: string;
  updatedAt: number | null;
}

export interface ExternalMcpTranscriptItemRecord {
  id?: string;
  role?: string;
  type: string;
  text?: string;
  name?: string;
  status?: string;
  output?: string;
}

export interface ExternalMcpTranscriptTurnRecord {
  id: string;
  status: string;
  items: ExternalMcpTranscriptItemRecord[];
}

export interface ExternalMcpSessionReadRecord {
  hostId: string;
  sessionId: string;
  provider: string;
  title: string;
  status: string;
  cwd: string | null;
  updatedAt: number | null;
  turns: ExternalMcpTranscriptTurnRecord[];
  truncated?: boolean;
}

export interface ExternalMcpCreateSessionInput {
  hostId: string;
  provider: ProviderId;
  workspaceId: string;
  model?: string;
  permission?: "default" | "readonly" | "workspace";
  prompt?: string;
}

export interface ExternalMcpCreateSessionResult {
  provider: ProviderId;
  sessionId: string;
  hostId: string;
  workspaceId: string;
  status: string;
}

export interface ExternalMcpSendPromptInput {
  hostId: string;
  sessionId: string;
  text: string;
  idempotencyKey?: string;
}

export interface ExternalMcpSendPromptResult {
  ok: boolean;
  hostId: string;
  sessionId: string;
  provider: string;
  status: string;
  turnId?: string | null;
}

export interface ExternalMcpApprovalOptionRecord {
  id: string;
  label: string;
}

export interface ExternalMcpApprovalRecord {
  id: string;
  hostId: string;
  sessionId: string | null;
  method: string;
  reason: string | null;
  summary: string | null;
  options: ExternalMcpApprovalOptionRecord[];
  createdAt: number | null;
}

export class ExternalMcpDomainError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = "ExternalMcpDomainError";
  }
}

export interface ExternalMcpBackend {
  listHosts(userId: string, opts: { includeDisabled: boolean; limit: number }): ExternalMcpHostRecord[];
  listWorkspaces(
    userId: string,
    opts: { hostId?: string; projectId?: string; limit: number },
  ): ExternalMcpWorkspaceRecord[];
  listSessions(
    userId: string,
    opts: { hostId: string; limit: number; search?: string },
  ): Promise<{ sessions: ExternalMcpSessionSummaryRecord[]; warnings: string[]; truncated: boolean }>;
  readSession(
    userId: string,
    opts: { hostId: string; sessionId: string; turns: number },
  ): Promise<ExternalMcpSessionReadRecord>;
  createSession(
    userId: string,
    input: ExternalMcpCreateSessionInput,
  ): Promise<ExternalMcpCreateSessionResult>;
  sendPrompt(
    userId: string,
    input: ExternalMcpSendPromptInput,
  ): Promise<ExternalMcpSendPromptResult>;
  listApprovals(
    userId: string,
    opts: { hostId?: string; limit: number },
  ): { approvals: ExternalMcpApprovalRecord[]; truncated: boolean };
}

export interface ExternalMcpContext {
  token: VerifiedExternalMcpToken;
  backend: ExternalMcpBackend;
}
