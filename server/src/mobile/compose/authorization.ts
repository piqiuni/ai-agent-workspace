import type { MobileIdentityRepository } from "../identity/repository.js";
import type { MobileCapability, StoredMobileGrant } from "../identity/types.js";
import type { MobileAuthContext, MobileAuthGrantScope } from "../protocol/types.js";
import { MobileProtocolError } from "../protocol/errors.js";

export type ComposeIdentityRepository = Pick<
  MobileIdentityRepository,
  "findDeviceById" | "listActiveGrants"
>;

export interface ComposeAuthorizationOptions {
  readonly identityRepository?: ComposeIdentityRepository;
  readonly now?: () => number;
}

export function strictGatewayId(auth: MobileAuthContext): string | null {
  if (
    typeof auth.gatewayId !== "string" ||
    auth.gatewayId.length === 0 ||
    auth.gatewayId.trim() !== auth.gatewayId
  ) {
    return null;
  }
  return auth.gatewayId;
}

function isUnexpired(
  constraints: { readonly expiresAt?: number } | undefined,
  now: number,
): boolean {
  return constraints?.expiresAt === undefined || constraints.expiresAt > now;
}

function sameResource(
  left: { readonly kind: string; readonly id: string },
  right: { readonly kind: string; readonly id: string },
): boolean {
  return left.kind === right.kind && left.id === right.id;
}

export class ComposeAuthorizer {
  private readonly identityRepository?: ComposeIdentityRepository;
  private readonly now: () => number;

  constructor(options: ComposeAuthorizationOptions = {}) {
    this.identityRepository = options.identityRepository;
    this.now = options.now ?? Date.now;
  }

  assertAuthenticated(auth: MobileAuthContext, signal?: AbortSignal): void {
    if (
      !auth ||
      typeof auth.userId !== "string" ||
      auth.userId.length === 0 ||
      typeof auth.deviceId !== "string" ||
      auth.deviceId.length === 0
    ) {
      throw new MobileProtocolError({
        code: "unauthenticated",
        messageKey: "mobile.error.unauthenticated",
        safeToRetrySameOperation: false,
      });
    }
    this.assertNotAborted(signal);
  }

  assertNotAborted(signal?: AbortSignal): void {
    if (!signal?.aborted) return;
    if (signal.reason instanceof MobileProtocolError) throw signal.reason;
    throw new MobileProtocolError({
      code: "deadline_exceeded",
      messageKey: "mobile.error.deadline_exceeded",
      safeToRetrySameOperation: true,
    });
  }

  /**
   * Returns active, unexpired grant scopes for `capability`. When an
   * `identityRepository` is attached, this also verifies live device status,
   * grant revision, and intersection with non-revoked SQLite grants so
   * mid-session revocation fails closed immediately.
   */
  activeScopes(
    auth: MobileAuthContext,
    capability: MobileCapability,
    at?: number,
  ): readonly MobileAuthGrantScope[] | null {
    const now = at ?? this.now();
    if (!auth.grants.includes(capability)) return [];
    const tokenScopes = (auth.grantScopes ?? []).filter(
      (scope) => scope.capability === capability && isUnexpired(scope.constraints, now),
    );
    if (tokenScopes.length === 0) return [];
    const repository = this.identityRepository;
    if (!repository) return tokenScopes;
    const device = repository.findDeviceById(auth.deviceId);
    if (!device || device.userId !== auth.userId || device.status !== "active") {
      return null;
    }
    const activeGrants = repository.listActiveGrants(auth.deviceId, auth.userId);
    const currentRevision = activeGrants.reduce(
      (max, grant) => Math.max(max, grant.grantRevision),
      0,
    );
    if (currentRevision <= 0 || String(currentRevision) !== auth.grantRevision) {
      return null;
    }
    return tokenScopes.filter((scope) =>
      activeGrants.some((grant) => isLiveMatch(grant, scope, now)),
    );
  }

  checkTargetsReadAccess(
    auth: MobileAuthContext,
    at?: number,
  ): "allowed" | "revoked" | "forbidden" {
    const gatewayId = strictGatewayId(auth);
    if (!gatewayId) return "forbidden";
    const scopes = this.activeScopes(auth, "sessions.read", at);
    if (scopes === null) return "revoked";
    if (scopes.length === 0) return "forbidden";
    const allowed = scopes.some(
      (scope) =>
        (scope.resource.kind === "gateway" && scope.resource.id === gatewayId) ||
        scope.resource.kind === "host" ||
        scope.resource.kind === "workspace" ||
        scope.resource.kind === "project",
    );
    return allowed ? "allowed" : "forbidden";
  }

  hasTargetsReadAccess(auth: MobileAuthContext, at?: number): boolean {
    return this.checkTargetsReadAccess(auth, at) === "allowed";
  }

  allowsHostRead(
    auth: MobileAuthContext,
    hostId: string,
    workspaceIdsOnHost: readonly string[],
    projectIdsOnHost: readonly string[],
    at?: number,
  ): boolean {
    const gatewayId = strictGatewayId(auth);
    if (!gatewayId) return false;
    const hostScopes = this.activeScopes(auth, "hosts.read", at);
    if (hostScopes === null || hostScopes.length === 0) return false;
    const hostGranted = hostScopes.some(
      (scope) =>
        (scope.resource.kind === "gateway" && scope.resource.id === gatewayId) ||
        (scope.resource.kind === "host" && scope.resource.id === hostId),
    );
    if (!hostGranted) return false;
    const sessionScopes = this.activeScopes(auth, "sessions.read", at);
    if (sessionScopes === null || sessionScopes.length === 0) return false;
    return sessionScopes.some(
      (scope) =>
        (scope.resource.kind === "gateway" && scope.resource.id === gatewayId) ||
        (scope.resource.kind === "host" && scope.resource.id === hostId) ||
        (scope.resource.kind === "workspace" && workspaceIdsOnHost.includes(scope.resource.id)) ||
        (scope.resource.kind === "project" && projectIdsOnHost.includes(scope.resource.id)),
    );
  }

  allowsWorkspaceRead(
    auth: MobileAuthContext,
    hostId: string,
    workspaceId: string,
    projectId: string | null,
    at?: number,
  ): boolean {
    const gatewayId = strictGatewayId(auth);
    if (!gatewayId) return false;
    const projectScopes = this.activeScopes(auth, "projects.read", at);
    if (projectScopes === null || projectScopes.length === 0) return false;
    const projectGranted = projectScopes.some(
      (scope) =>
        (scope.resource.kind === "gateway" && scope.resource.id === gatewayId) ||
        (scope.resource.kind === "workspace" && scope.resource.id === workspaceId) ||
        (projectId !== null && scope.resource.kind === "project" && scope.resource.id === projectId),
    );
    if (!projectGranted) return false;
    const sessionScopes = this.activeScopes(auth, "sessions.read", at);
    if (sessionScopes === null || sessionScopes.length === 0) return false;
    return sessionScopes.some(
      (scope) =>
        (scope.resource.kind === "gateway" && scope.resource.id === gatewayId) ||
        (scope.resource.kind === "host" && scope.resource.id === hostId) ||
        (scope.resource.kind === "workspace" && scope.resource.id === workspaceId) ||
        (projectId !== null && scope.resource.kind === "project" && scope.resource.id === projectId),
    );
  }

  allowsModelRead(
    auth: MobileAuthContext,
    endpointId: string | null,
    modelId: string | null,
    at?: number,
  ): boolean {
    const gatewayId = strictGatewayId(auth);
    if (!gatewayId) return false;
    const scopes = this.activeScopes(auth, "models.read", at);
    if (scopes === null || scopes.length === 0) return false;
    if (scopes.some((scope) => scope.resource.kind === "gateway" && scope.resource.id === gatewayId)) {
      return true;
    }
    if (!endpointId || !modelId) return false;
    const modelKey = `${endpointId}::${modelId}`;
    return scopes.some(
      (scope) => scope.resource.kind === "model" && scope.resource.id === modelKey,
    );
  }

  checkCliCreate(
    auth: MobileAuthContext,
    hostId: string,
    workspaceId: string,
    at?: number,
  ): "allowed" | "revoked" | "forbidden" {
    const gatewayId = strictGatewayId(auth);
    if (!gatewayId) return "forbidden";
    const scopes = this.activeScopes(auth, "sessions.create", at);
    if (scopes === null) return "revoked";
    const allowed = scopes.some(
      (scope) =>
        (scope.resource.kind === "workspace" && scope.resource.id === workspaceId) ||
        (scope.resource.kind === "host" && scope.resource.id === hostId) ||
        (scope.resource.kind === "gateway" && scope.resource.id === gatewayId),
    );
    return allowed ? "allowed" : "forbidden";
  }

  checkAssistantCreate(
    auth: MobileAuthContext,
    target: {
      readonly endpointId: string | null;
      readonly modelId: string | null;
      readonly hasInitialPrompt: boolean;
    },
    at?: number,
  ): "allowed" | "revoked" | "forbidden" {
    const gatewayId = strictGatewayId(auth);
    if (!gatewayId) return "forbidden";
    const createScopes = this.activeScopes(auth, "sessions.create", at);
    if (createScopes === null) return "revoked";
    const createAllowed = createScopes.some(
      (scope) => scope.resource.kind === "gateway" && scope.resource.id === gatewayId,
    );
    if (!createAllowed) return "forbidden";
    const chatScopes = this.activeScopes(auth, "models.chat", at);
    if (chatScopes === null) return "revoked";
    const gatewayChat = chatScopes.some(
      (scope) => scope.resource.kind === "gateway" && scope.resource.id === gatewayId,
    );
    if (gatewayChat) return "allowed";
    if (!target.hasInitialPrompt) return "forbidden";
    if (!target.endpointId || !target.modelId) return "forbidden";
    const modelKey = `${target.endpointId}::${target.modelId}`;
    return chatScopes.some(
      (scope) => scope.resource.kind === "model" && scope.resource.id === modelKey,
    )
      ? "allowed"
      : "forbidden";
  }
}

function isLiveMatch(
  grant: StoredMobileGrant,
  scope: MobileAuthGrantScope,
  now: number,
): boolean {
  return (
    grant.revokedAt === null &&
    grant.capability === scope.capability &&
    sameResource(grant.resource, scope.resource) &&
    isUnexpired(grant.constraints, now)
  );
}
