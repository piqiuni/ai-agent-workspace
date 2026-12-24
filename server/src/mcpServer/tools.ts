import type { ProviderId } from "../contracts.js";
import { tokenHasScope } from "./tokenStore.js";
import {
  boundOutputPayload,
  pathBasenameLabel,
  redactExternalText,
  redactSecretPatterns,
  sanitizeApproval,
  sanitizeHost,
  sanitizeSessionSummary,
  sanitizeTranscriptTurn,
  sanitizeWorkspace,
} from "./sanitize.js";
import { createDefaultExternalMcpBackend } from "./backend.js";
import {
  EXTERNAL_MCP_DEFAULT_LIST_LIMIT,
  EXTERNAL_MCP_DEFAULT_TURNS,
  EXTERNAL_MCP_MAX_LIST_LIMIT,
  EXTERNAL_MCP_MAX_OUTPUT_BYTES,
  EXTERNAL_MCP_MAX_PROMPT_CHARS,
  EXTERNAL_MCP_MAX_TURNS,
  ExternalMcpDomainError,
  JSON_RPC_ERRORS,
  type ExternalMcpContext,
  type ExternalMcpScope,
  type ExternalMcpToolCallResult,
  type ExternalMcpToolDefinition,
} from "./types.js";

export {
  boundOutputPayload,
  createDefaultExternalMcpBackend,
  pathBasenameLabel,
  redactExternalText,
  redactSecretPatterns,
};

export class McpProtocolError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "McpProtocolError";
  }
}

interface ToolSpec {
  scope: ExternalMcpScope;
  definition: ExternalMcpToolDefinition;
  handler: (args: Record<string, unknown>, context: ExternalMcpContext) => Promise<Record<string, unknown>>;
}

const VALID_PROVIDERS = new Set<string>(["codex", "agy", "claude-code"]);
const SAFE_PERMISSIONS = new Set<string>(["default", "readonly", "workspace"]);

function assertAllowedKeys(args: Record<string, unknown>, allowed: readonly string[]): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(args)) {
    if (!allowedSet.has(key)) {
      throw new McpProtocolError(JSON_RPC_ERRORS.invalidParams, `Unexpected argument: ${key}`);
    }
  }
}

function readOptionalString(
  args: Record<string, unknown>,
  key: string,
  maxLen: number,
): string | undefined {
  if (!Object.prototype.hasOwnProperty.call(args, key) || args[key] === undefined) return undefined;
  const val = args[key];
  if (typeof val !== "string") {
    throw new McpProtocolError(JSON_RPC_ERRORS.invalidParams, `${key} must be a string`);
  }
  const trimmed = val.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > maxLen || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(trimmed)) {
    throw new McpProtocolError(JSON_RPC_ERRORS.invalidParams, `${key} is invalid or too long`);
  }
  return trimmed;
}

function readRequiredString(
  args: Record<string, unknown>,
  key: string,
  maxLen: number,
): string {
  const value = readOptionalString(args, key, maxLen);
  if (!value) {
    throw new McpProtocolError(JSON_RPC_ERRORS.invalidParams, `${key} is required`);
  }
  return value;
}

function readBoundedInt(
  args: Record<string, unknown>,
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (!Object.prototype.hasOwnProperty.call(args, key) || args[key] === undefined) return fallback;
  const value = args[key];
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new McpProtocolError(
      JSON_RPC_ERRORS.invalidParams,
      `${key} must be an integer between ${min} and ${max}`,
    );
  }
  return value;
}

function readOptionalBoolean(args: Record<string, unknown>, key: string, fallback: boolean): boolean {
  if (!Object.prototype.hasOwnProperty.call(args, key) || args[key] === undefined) return fallback;
  if (typeof args[key] !== "boolean") {
    throw new McpProtocolError(JSON_RPC_ERRORS.invalidParams, `${key} must be a boolean`);
  }
  return args[key];
}

const TOOL_SPECS: readonly ToolSpec[] = [
  {
    scope: "hosts:read",
    definition: {
      name: "sovrel_list_hosts",
      description: "List sanitized hosts owned by the authenticated token user.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          includeDisabled: { type: "boolean", description: "Include disabled hosts." },
          limit: { type: "integer", minimum: 1, maximum: EXTERNAL_MCP_MAX_LIST_LIMIT },
        },
      },
    },
    handler: async (args, context) => {
      assertAllowedKeys(args, ["includeDisabled", "limit"]);
      const includeDisabled = readOptionalBoolean(args, "includeDisabled", false);
      const limit = readBoundedInt(args, "limit", EXTERNAL_MCP_DEFAULT_LIST_LIMIT, 1, EXTERNAL_MCP_MAX_LIST_LIMIT);
      const hosts = context.backend.listHosts(context.token.userId, { includeDisabled, limit });
      return {
        hosts: hosts.slice(0, limit).map(sanitizeHost),
        truncated: hosts.length > limit,
      };
    },
  },
  {
    scope: "workspaces:read",
    definition: {
      name: "sovrel_list_workspaces",
      description: "List verified workspaces owned by the token user without exposing raw filesystem paths.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          hostId: { type: "string", maxLength: 120 },
          projectId: { type: "string", maxLength: 120 },
          limit: { type: "integer", minimum: 1, maximum: EXTERNAL_MCP_MAX_LIST_LIMIT },
        },
      },
    },
    handler: async (args, context) => {
      assertAllowedKeys(args, ["hostId", "projectId", "limit"]);
      const hostId = readOptionalString(args, "hostId", 120);
      const projectId = readOptionalString(args, "projectId", 120);
      const limit = readBoundedInt(args, "limit", EXTERNAL_MCP_DEFAULT_LIST_LIMIT, 1, EXTERNAL_MCP_MAX_LIST_LIMIT);
      const workspaces = context.backend.listWorkspaces(context.token.userId, {
        ...(hostId ? { hostId } : {}),
        ...(projectId ? { projectId } : {}),
        limit,
      });
      return {
        workspaces: workspaces.slice(0, limit).map(sanitizeWorkspace),
        truncated: workspaces.length > limit,
      };
    },
  },
  {
    scope: "sessions:read",
    definition: {
      name: "sovrel_list_sessions",
      description: "List sanitized agent sessions on a user-owned host.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["hostId"],
        properties: {
          hostId: { type: "string", maxLength: 120 },
          limit: { type: "integer", minimum: 1, maximum: EXTERNAL_MCP_MAX_LIST_LIMIT },
          search: { type: "string", maxLength: 160 },
        },
      },
    },
    handler: async (args, context) => {
      assertAllowedKeys(args, ["hostId", "limit", "search"]);
      const hostId = readRequiredString(args, "hostId", 120);
      const limit = readBoundedInt(args, "limit", EXTERNAL_MCP_DEFAULT_LIST_LIMIT, 1, EXTERNAL_MCP_MAX_LIST_LIMIT);
      const search = readOptionalString(args, "search", 160);
      const result = await context.backend.listSessions(context.token.userId, {
        hostId,
        limit,
        ...(search ? { search } : {}),
      });
      return {
        hostId,
        sessions: result.sessions.slice(0, limit).map(sanitizeSessionSummary),
        warnings: result.warnings.slice(0, 8).map((w) => redactExternalText(w, 200)),
        truncated: result.truncated || result.sessions.length > limit,
      };
    },
  },
  {
    scope: "sessions:read",
    definition: {
      name: "sovrel_read_session",
      description: "Read a bounded, sanitized transcript for a session on a user-owned host.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["hostId", "sessionId"],
        properties: {
          hostId: { type: "string", maxLength: 120 },
          sessionId: { type: "string", maxLength: 200 },
          turns: { type: "integer", minimum: 1, maximum: EXTERNAL_MCP_MAX_TURNS },
        },
      },
    },
    handler: async (args, context) => {
      assertAllowedKeys(args, ["hostId", "sessionId", "turns"]);
      const hostId = readRequiredString(args, "hostId", 120);
      const sessionId = readRequiredString(args, "sessionId", 200);
      const turns = readBoundedInt(args, "turns", EXTERNAL_MCP_DEFAULT_TURNS, 1, EXTERNAL_MCP_MAX_TURNS);
      const result = await context.backend.readSession(context.token.userId, {
        hostId,
        sessionId,
        turns,
      });
      return {
        hostId: result.hostId,
        sessionId: result.sessionId,
        provider: result.provider,
        title: redactExternalText(result.title, 200),
        status: result.status,
        cwdLabel: pathBasenameLabel(result.cwd),
        updatedAt: result.updatedAt,
        turns: result.turns.slice(0, turns).map(sanitizeTranscriptTurn),
        truncated: Boolean(result.truncated) || result.turns.length > turns,
      };
    },
  },
  {
    scope: "sessions:write",
    definition: {
      name: "sovrel_create_session",
      description: "Create a new agent session bound to an existing verified workspaceId (no raw cwd or full permission mode).",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["hostId", "provider", "workspaceId"],
        properties: {
          hostId: { type: "string", maxLength: 120 },
          provider: { type: "string", enum: ["codex", "agy", "claude-code"] },
          workspaceId: { type: "string", maxLength: 120 },
          model: { type: "string", maxLength: 160 },
          permission: { type: "string", enum: ["default", "readonly", "workspace"] },
          prompt: { type: "string", maxLength: EXTERNAL_MCP_MAX_PROMPT_CHARS },
        },
      },
    },
    handler: async (args, context) => {
      assertAllowedKeys(args, ["hostId", "provider", "workspaceId", "model", "permission", "prompt"]);
      const hostId = readRequiredString(args, "hostId", 120);
      const provider = readRequiredString(args, "provider", 40);
      if (!VALID_PROVIDERS.has(provider)) {
        throw new McpProtocolError(JSON_RPC_ERRORS.invalidParams, "provider must be codex, agy, or claude-code");
      }
      const workspaceId = readRequiredString(args, "workspaceId", 120);
      const model = readOptionalString(args, "model", 160);
      const permission = readOptionalString(args, "permission", 32) ?? "default";
      if (!SAFE_PERMISSIONS.has(permission)) {
        throw new McpProtocolError(
          JSON_RPC_ERRORS.invalidParams,
          "permission must be default, readonly, or workspace",
        );
      }
      const prompt = readOptionalString(args, "prompt", EXTERNAL_MCP_MAX_PROMPT_CHARS);
      const created = await context.backend.createSession(context.token.userId, {
        hostId,
        provider: provider as ProviderId,
        workspaceId,
        ...(model ? { model } : {}),
        permission: permission as "default" | "readonly" | "workspace",
        ...(prompt ? { prompt } : {}),
      });
      return {
        provider: created.provider,
        sessionId: created.sessionId,
        hostId: created.hostId,
        workspaceId: created.workspaceId,
        status: created.status,
      };
    },
  },
  {
    scope: "sessions:write",
    definition: {
      name: "sovrel_send_prompt",
      description: "Send a bounded prompt message to an existing writable session owned by the token user.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["hostId", "sessionId", "text"],
        properties: {
          hostId: { type: "string", maxLength: 120 },
          sessionId: { type: "string", maxLength: 200 },
          text: { type: "string", minLength: 1, maxLength: EXTERNAL_MCP_MAX_PROMPT_CHARS },
          idempotencyKey: { type: "string", maxLength: 120 },
        },
      },
    },
    handler: async (args, context) => {
      assertAllowedKeys(args, ["hostId", "sessionId", "text", "idempotencyKey"]);
      const hostId = readRequiredString(args, "hostId", 120);
      const sessionId = readRequiredString(args, "sessionId", 200);
      const text = readRequiredString(args, "text", EXTERNAL_MCP_MAX_PROMPT_CHARS);
      const idempotencyKey = readOptionalString(args, "idempotencyKey", 120);
      const sent = await context.backend.sendPrompt(context.token.userId, {
        hostId,
        sessionId,
        text,
        ...(idempotencyKey ? { idempotencyKey } : {}),
      });
      return {
        ok: sent.ok,
        hostId: sent.hostId,
        sessionId: sent.sessionId,
        provider: sent.provider,
        status: sent.status,
        ...(sent.turnId !== undefined ? { turnId: sent.turnId } : {}),
      };
    },
  },
  {
    scope: "approvals:read",
    definition: {
      name: "sovrel_list_approvals",
      description: "Read-only list of sanitized pending approvals across user-owned hosts.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          hostId: { type: "string", maxLength: 120 },
          limit: { type: "integer", minimum: 1, maximum: EXTERNAL_MCP_MAX_LIST_LIMIT },
        },
      },
    },
    handler: async (args, context) => {
      assertAllowedKeys(args, ["hostId", "limit"]);
      const hostId = readOptionalString(args, "hostId", 120);
      const limit = readBoundedInt(args, "limit", EXTERNAL_MCP_DEFAULT_LIST_LIMIT, 1, EXTERNAL_MCP_MAX_LIST_LIMIT);
      const result = context.backend.listApprovals(context.token.userId, {
        ...(hostId ? { hostId } : {}),
        limit,
      });
      return {
        approvals: result.approvals.slice(0, limit).map(sanitizeApproval),
        truncated: result.truncated || result.approvals.length > limit,
      };
    },
  },
];

const TOOL_MAP = new Map<string, ToolSpec>(TOOL_SPECS.map((spec) => [spec.definition.name, spec]));

export function listToolsForScopes(scopes: readonly ExternalMcpScope[]): ExternalMcpToolDefinition[] {
  return TOOL_SPECS.filter((spec) => scopes.includes(spec.scope)).map((spec) => spec.definition);
}

export async function callExternalMcpTool(
  toolName: string,
  args: Record<string, unknown>,
  context: ExternalMcpContext,
): Promise<ExternalMcpToolCallResult> {
  const spec = TOOL_MAP.get(toolName);
  if (!spec) {
    throw new McpProtocolError(JSON_RPC_ERRORS.invalidParams, `Unknown tool: ${toolName}`);
  }
  if (!tokenHasScope(context.token, spec.scope)) {
    throw new McpProtocolError(
      JSON_RPC_ERRORS.insufficientScope,
      `Token lacks required scope: ${spec.scope}`,
      { code: "insufficient_scope", requiredScope: spec.scope },
    );
  }
  try {
    const raw = await spec.handler(args, context);
    const bounded = boundOutputPayload(raw, EXTERNAL_MCP_MAX_OUTPUT_BYTES);
    return {
      content: [{ type: "text", text: JSON.stringify(bounded) }],
      structuredContent: bounded,
    };
  } catch (error) {
    if (error instanceof McpProtocolError) throw error;
    if (error instanceof ExternalMcpDomainError) {
      return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify({ code: error.code, error: redactExternalText(error.message, 320) }) }],
      };
    }
    return {
      isError: true,
      content: [{
        type: "text",
        text: JSON.stringify({
          code: "tool_failed",
          error: redactExternalText(error instanceof Error ? error.message : "tool execution failed", 240),
        }),
      }],
    };
  }
}
