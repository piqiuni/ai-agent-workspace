import { createHash } from "node:crypto";
import type {
  MobileAuthContext,
  MobileAuthGrantScope,
} from "../protocol/types.js";
import { MobileProtocolError } from "../protocol/errors.js";
import type { MobileRunsAccess } from "./types.js";

function activeGrantScopes(
  auth: MobileAuthContext,
  capability: string,
  now: number,
): readonly MobileAuthGrantScope[] {
  if (!auth.grants.includes(capability)) return [];
  return (auth.grantScopes ?? []).filter(
    (scope) =>
      scope.capability === capability &&
      (scope.constraints.expiresAt === undefined ||
        scope.constraints.expiresAt > now),
  );
}

function hasGatewayScope(
  auth: MobileAuthContext,
  scopes: readonly MobileAuthGrantScope[],
): boolean {
  const gatewayId =
    typeof auth.gatewayId === "string" ? auth.gatewayId.trim() : "";
  return (
    gatewayId.length > 0 &&
    scopes.some(
      (scope) =>
        scope.resource.kind === "gateway" &&
        scope.resource.id === gatewayId,
    )
  );
}

export function resolveTasksReadAccess(
  auth: MobileAuthContext,
  now: number,
): MobileRunsAccess {
  const scopes = activeGrantScopes(auth, "tasks.read", now);
  const gatewayTaskScope = hasGatewayScope(auth, scopes);
  const taskIds = [...new Set(
    scopes
      .filter((scope) => scope.resource.kind === "task")
      .map((scope) => scope.resource.id),
  )].sort();
  if (!gatewayTaskScope && taskIds.length === 0) forbidden();
  return Object.freeze({
    gatewayTaskScope,
    taskIds: Object.freeze(taskIds),
    artifactGatewayScope: false,
    workspaceIds: Object.freeze([]),
    conversationIds: Object.freeze([]),
    serviceIds: Object.freeze([]),
  });
}

export function resolveArtifactsReadAccess(
  auth: MobileAuthContext,
  now: number,
): MobileRunsAccess {
  const scopes = activeGrantScopes(auth, "transcripts.read", now);
  const artifactGatewayScope = hasGatewayScope(auth, scopes);
  const workspaceIds = [...new Set(
    scopes
      .filter((scope) => scope.resource.kind === "workspace")
      .map((scope) => scope.resource.id),
  )].sort();
  const conversationIds = [...new Set(
    scopes
      .filter((scope) => scope.resource.kind === "conversation")
      .map((scope) => scope.resource.id),
  )].sort();
  if (
    !artifactGatewayScope &&
    workspaceIds.length === 0 &&
    conversationIds.length === 0
  ) {
    forbidden();
  }
  const serviceIds = [...new Set(
    activeGrantScopes(auth, "services.open", now)
      .filter((scope) => scope.resource.kind === "service")
      .map((scope) => scope.resource.id),
  )].sort();
  return Object.freeze({
    gatewayTaskScope: false,
    taskIds: Object.freeze([]),
    artifactGatewayScope,
    workspaceIds: Object.freeze(workspaceIds),
    conversationIds: Object.freeze(conversationIds),
    serviceIds: Object.freeze(serviceIds),
  });
}

export function mobileRunsScopeDigest(auth: MobileAuthContext): string {
  const scopes = [...(auth.grantScopes ?? [])]
    .map((scope) => ({
      capability: scope.capability,
      kind: scope.resource.kind,
      id: scope.resource.id,
      expiresAt: scope.constraints.expiresAt ?? null,
    }))
    .sort((left, right) =>
      left.capability.localeCompare(right.capability) ||
      left.kind.localeCompare(right.kind) ||
      left.id.localeCompare(right.id) ||
      (left.expiresAt ?? -1) - (right.expiresAt ?? -1),
    );
  return createHash("sha256")
    .update(
      JSON.stringify({
        gatewayId: auth.gatewayId ?? null,
        user: auth.userId,
        device: auth.deviceId,
        revision: auth.grantRevision,
        scopes,
      }),
      "utf8",
    )
    .digest("hex");
}

function forbidden(): never {
  throw new MobileProtocolError({
    code: "forbidden",
    messageKey: "mobile.error.forbidden",
    safeToRetrySameOperation: false,
  });
}
