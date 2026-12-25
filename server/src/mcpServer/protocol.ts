import { productVersion } from "../productVersion.js";
import { callExternalMcpTool, listToolsForScopes, McpProtocolError } from "./tools.js";
import {
  JSON_RPC_ERRORS,
  MCP_PROTOCOL_VERSION,
  MCP_SUPPORTED_PROTOCOL_VERSIONS,
  type ExternalMcpContext,
  type JsonRpcErrorResponse,
  type JsonRpcResponse,
} from "./types.js";

export type DispatchOutcome =
  | { kind: "notification" }
  | { kind: "response"; body: JsonRpcResponse };

export function jsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcErrorResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validId(value: unknown): string | number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return null;
}

function negotiateProtocolVersion(clientVersion: unknown): string {
  if (
    typeof clientVersion === "string" &&
    (MCP_SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(clientVersion)
  ) {
    return clientVersion;
  }
  return MCP_PROTOCOL_VERSION;
}

export async function handleMcpJsonRpcPayload(
  payload: unknown,
  context: ExternalMcpContext,
): Promise<DispatchOutcome> {
  if (!isPlainObject(payload)) {
    return {
      kind: "response",
      body: jsonRpcError(null, JSON_RPC_ERRORS.invalidRequest, "JSON-RPC request must be an object"),
    };
  }
  const hasId = Object.prototype.hasOwnProperty.call(payload, "id");
  const id = hasId ? (validId(payload.id) ?? null) : null;
  if (payload.jsonrpc !== "2.0" || typeof payload.method !== "string" || !payload.method.trim()) {
    return {
      kind: "response",
      body: jsonRpcError(id, JSON_RPC_ERRORS.invalidRequest, "Invalid JSON-RPC 2.0 envelope"),
    };
  }
  if (payload.params !== undefined && !isPlainObject(payload.params)) {
    return {
      kind: "response",
      body: jsonRpcError(id, JSON_RPC_ERRORS.invalidParams, "params must be an object"),
    };
  }
  const method = payload.method.trim();
  const params = payload.params ?? {};

  if (method === "notifications/initialized" || method.startsWith("notifications/")) {
    if (!hasId) return { kind: "notification" };
    return { kind: "response", body: { jsonrpc: "2.0", id, result: {} } };
  }

  try {
    if (method === "initialize") {
      return {
        kind: "response",
        body: {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: negotiateProtocolVersion(params.protocolVersion),
            capabilities: {
              tools: { listChanged: false },
            },
            serverInfo: {
              name: "sovrel-external-mcp",
              version: productVersion(),
            },
            instructions:
              "Scoped external MCP surface for Sovrel. Arbitrary shell, filesystem, git mutation, and approval decision actions are disabled.",
          },
        },
      };
    }
    if (method === "ping") {
      return { kind: "response", body: { jsonrpc: "2.0", id, result: {} } };
    }
    if (method === "tools/list") {
      return {
        kind: "response",
        body: {
          jsonrpc: "2.0",
          id,
          result: {
            tools: listToolsForScopes(context.token.scopes),
          },
        },
      };
    }
    if (method === "tools/call") {
      const toolName = params.name;
      if (typeof toolName !== "string" || !toolName.trim()) {
        return {
          kind: "response",
          body: jsonRpcError(id, JSON_RPC_ERRORS.invalidParams, "tools/call requires string params.name"),
        };
      }
      const rawArgs = params.arguments === undefined ? {} : params.arguments;
      if (!isPlainObject(rawArgs)) {
        return {
          kind: "response",
          body: jsonRpcError(id, JSON_RPC_ERRORS.invalidParams, "tools/call params.arguments must be an object"),
        };
      }
      const result = await callExternalMcpTool(toolName.trim(), rawArgs, context);
      return { kind: "response", body: { jsonrpc: "2.0", id, result } };
    }

    return {
      kind: "response",
      body: jsonRpcError(id, JSON_RPC_ERRORS.methodNotFound, `Unsupported MCP method: ${method}`),
    };
  } catch (error) {
    if (error instanceof McpProtocolError) {
      return {
        kind: "response",
        body: jsonRpcError(id, error.code, error.message, error.data),
      };
    }
    return {
      kind: "response",
      body: jsonRpcError(id, JSON_RPC_ERRORS.internalError, "internal MCP execution error"),
    };
  }
}
