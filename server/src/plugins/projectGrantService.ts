import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  insertPluginProjectGrant, listPluginProjectGrants,
  type StoredPluginProjectGrant,
} from "../db/pluginProjectGrants.js";
import { requiredProjectPermissions } from "./projectAccess.js";
import { negotiatePluginCompatibility } from "./pluginCompatibility.js";
import type { PluginManifestSummary } from "./types.js";

export class ProjectExtensionError extends Error {
  constructor(public code: string, public status: number, message: string) {
    super(message);
  }
}

export function pluginManifestDigest(plugin: PluginManifestSummary): string {
  return crypto.createHash("sha256").update(JSON.stringify(plugin)).digest("hex");
}

export function mutateProjectGrant(
  database: DatabaseSync,
  input: { userId: string; projectId: string; operationId: string;
    action: "grant" | "revoke"; plugin?: PluginManifestSummary;
    body: Record<string, unknown>; grantId?: string },
): StoredPluginProjectGrant {
  const fail = (code: string, status: number, message: string): never => {
    throw new ProjectExtensionError(code, status, message);
  };
  if (!/^[a-zA-Z0-9_-]{8,128}$/.test(input.operationId)) {
    fail("validation_failed", 400, "A valid operationId is required");
  }
  const requestDigest = crypto.createHash("sha256").update(JSON.stringify({
    projectId: input.projectId, action: input.action,
    grantId: input.grantId ?? null, body: input.body,
  })).digest("hex");
  database.exec("BEGIN IMMEDIATE");
  try {
    const owner = database.prepare(
      "SELECT id FROM projects WHERE id = ? AND user_id = ?",
    ).get(input.projectId, input.userId);
    if (!owner) fail("project_not_found", 404, "Project not found");
    const previous = database.prepare(
      "SELECT * FROM plugin_project_operations WHERE user_id = ? AND operation_id = ?",
    ).get(input.userId, input.operationId) as Record<string, unknown> | undefined;
    if (previous) {
      if (previous.request_digest !== requestDigest || previous.project_id !== input.projectId) {
        fail("conflict", 409, "operationId was already used for a different request");
      }
      database.exec("COMMIT");
      return JSON.parse(String(previous.response_json)) as StoredPluginProjectGrant;
    }
    const grants = listPluginProjectGrants(database, input.userId, input.projectId);
    let result: StoredPluginProjectGrant;
    if (input.action === "grant") {
      const plugin = input.plugin;
      if (!plugin) fail("plugin_not_found", 404, "Plugin not found");
      const manifest = plugin!;
      if (!negotiatePluginCompatibility(manifest).compatible ||
          manifest.schemaVersion !== "sovrel-plugin-v3") {
        fail("incompatible", 409, "Plugin does not support project authorization");
      }
      const digest = pluginManifestDigest(manifest);
      if (input.body.manifestDigest !== digest) {
        fail("revision_conflict", 409, "Plugin declaration changed; review it again");
      }
      const permissions = requiredProjectPermissions(manifest).sort();
      const requested = input.body.permissions;
      if (!Array.isArray(requested) || requested.some((value) => typeof value !== "string") ||
          JSON.stringify([...requested].sort()) !== JSON.stringify(permissions) ||
          permissions.length === 0) {
        fail("validation_failed", 400, "Grant must match the declared project permissions");
      }
      if (grants.some((grant) => grant.pluginId === manifest.id && grant.status === "active")) {
        fail("conflict", 409, "Revoke the existing grant before granting again");
      }
      result = {
        grantId: crypto.randomUUID(), projectId: input.projectId,
        pluginId: manifest.id, namespace: manifest.namespace, permissions,
        manifestDigest: digest, status: "active", grantedAt: Date.now(),
        revokedAt: null, revision: 1,
      };
      insertPluginProjectGrant(database, input.userId, result);
    } else {
      const current = grants.find((grant) => grant.grantId === input.grantId);
      if (!current) fail("grant_not_found", 404, "Project grant not found");
      const grant = current!;
      if (input.body.expectedRevision !== grant.revision) {
        fail("revision_conflict", 409, "Project grant changed; refresh before revoking");
      }
      result = grant.status === "revoked" ? grant : {
        ...grant, status: "revoked", revokedAt: Date.now(), revision: grant.revision + 1,
      };
      database.prepare(
        `UPDATE plugin_project_grants SET status=?,revoked_at=?,revision=?
         WHERE grant_id=? AND user_id=? AND project_id=?`,
      ).run(result.status, result.revokedAt, result.revision,
        result.grantId, input.userId, input.projectId);
    }
    database.prepare(
      `INSERT INTO plugin_project_operations
       (user_id,operation_id,project_id,request_digest,response_json) VALUES (?,?,?,?,?)`,
    ).run(input.userId, input.operationId, input.projectId, requestDigest, JSON.stringify(result));
    database.exec("COMMIT");
    return result;
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}
