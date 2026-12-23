import type { DatabaseSync } from "node:sqlite";
import {
  parseConversationIdentityKey,
  type ProviderId,
} from "../../contracts.js";
import { parseTaskId } from "../../taskProjection.js";
import { gatewaySessionId } from "../protocol/sessionProjection.js";
import type { MobileResourceAuthorizer } from "./repository.js";
import type { MobileResourceRef } from "./types.js";

type Row = Record<string, unknown>;

export function createDatabaseMobileResourceAuthorizer(
  database: DatabaseSync,
): MobileResourceAuthorizer {
  return {
    isOwnedByUser(userId: string, resource: MobileResourceRef): boolean {
      if (!safeIdentity(userId) || !resource.id || !safeIdentity(resource.id)) return false;
      try {
        switch (resource.kind) {
          case "host":
            return ownedRow(database, "hosts", userId, resource.id);
          case "workspace":
            return ownedRow(database, "workspaces", userId, resource.id);
          case "project":
            return ownedRow(database, "projects", userId, resource.id);
          case "conversation":
            return ownsConversation(database, userId, resource.id);
          case "task":
            return ownsTask(database, userId, resource.id);
          case "model":
            return ownsModel(database, userId, resource.id);
          default:
            return false;
        }
      } catch {
        return false;
      }
    },
  };
}

function safeIdentity(value: string): boolean {
  return value.length > 0 && value.length <= 500 && !/[\u0000-\u001f\u007f]/.test(value);
}

function tableExists(database: DatabaseSync, table: string): boolean {
  return Boolean(
    database
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table),
  );
}

function ownedRow(
  database: DatabaseSync,
  table: "hosts" | "workspaces" | "projects",
  userId: string,
  id: string,
): boolean {
  if (!tableExists(database, table)) return false;
  return Boolean(
    database
      .prepare(`SELECT 1 AS ok FROM ${table} WHERE user_id = ? AND id = ?`)
      .get(userId, id),
  );
}

function ownsConversation(database: DatabaseSync, userId: string, id: string): boolean {
  if (
    tableExists(database, "model_gateway_chats") &&
    database
      .prepare("SELECT 1 AS ok FROM model_gateway_chats WHERE user_id = ? AND id = ?")
      .get(userId, id)
  ) {
    return true;
  }

  const identity = parseConversationIdentityKey(id);
  if (identity) {
    return ownedHost(database, userId, identity.hostId);
  }

  if (!id.startsWith("sess:v1:") || !tableExists(database, "conversation_state")) {
    return false;
  }
  const rows = database
    .prepare(
      "SELECT conversation_id, provider, host_id, native_id FROM conversation_state WHERE user_id = ?",
    )
    .all(userId) as Row[];
  for (const row of rows) {
    if (
      row.conversation_id === id ||
      (typeof row.provider === "string" &&
        isMobileProvider(row.provider) &&
        typeof row.host_id === "string" &&
        typeof row.native_id === "string" &&
        gatewaySessionId(row.host_id, row.provider, row.native_id) === id)
    ) {
      return true;
    }
  }
  return false;
}

function ownsTask(database: DatabaseSync, userId: string, id: string): boolean {
  const parsed = parseTaskId(id);
  if (!parsed || parsed.parts.length < 2) return false;
  return ownedHost(database, userId, parsed.parts[0]!);
}

function ownsModel(database: DatabaseSync, userId: string, id: string): boolean {
  const separator = id.indexOf("::");
  if (separator <= 0 || separator >= id.length - 2) return false;
  const endpointId = id.slice(0, separator);
  const modelId = id.slice(separator + 2);
  if (!tableExists(database, "model_gateway_endpoints")) return false;
  const row = database
    .prepare(
      "SELECT models_json FROM model_gateway_endpoints WHERE user_id = ? AND id = ?",
    )
    .get(userId, endpointId) as { models_json?: unknown } | undefined;
  if (!row || typeof row.models_json !== "string") return false;
  try {
    const models = JSON.parse(row.models_json) as unknown;
    return (
      Array.isArray(models) &&
      models.some(
        (entry) =>
          typeof entry === "object" &&
          entry !== null &&
          (entry as { modelId?: unknown }).modelId === modelId,
      )
    );
  } catch {
    return false;
  }
}

function ownedHost(database: DatabaseSync, userId: string, hostId: string): boolean {
  return ownedRow(database, "hosts", userId, hostId);
}

function isMobileProvider(value: string): value is Extract<
  ProviderId,
  "codex" | "claude-code" | "agy"
> {
  return value === "codex" || value === "claude-code" || value === "agy";
}
