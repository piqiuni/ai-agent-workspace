import type { MobileIdentityRepository } from "../identity/repository.js";
import type {
  MobileCapability,
  StoredMobileGrant,
} from "../identity/types.js";
import type {
  MobileAuthContext,
  MobileAuthGrantScope,
} from "../protocol/types.js";

export type ComposerIdentityRepository = Pick<
  MobileIdentityRepository,
  "findDeviceById" | "listActiveGrants"
>;

export interface ComposerAuthorizationTarget {
  readonly sessionId: string;
  readonly workspaceId: string;
}

export interface ComposerAuthorizationOptions {
  readonly identityRepository?: ComposerIdentityRepository;
  readonly now?: () => number;
}

export class ComposerAuthorization {
  private readonly identityRepository?: ComposerIdentityRepository;
  private readonly now: () => number;

  constructor(options: ComposerAuthorizationOptions = {}) {
    this.identityRepository = options.identityRepository;
    this.now = options.now ?? Date.now;
  }

  allows(
    auth: MobileAuthContext,
    capability: "sessions.send" | "sessions.interrupt" | "files.upload",
    target: ComposerAuthorizationTarget,
  ): boolean {
    return this.matchingGrants(auth, capability, target).length > 0;
  }

  uploadMaxBytes(
    auth: MobileAuthContext,
    target: ComposerAuthorizationTarget,
    defaultBytes: number,
  ): number {
    const grants = this.matchingGrants(auth, "files.upload", target);
    if (grants.length === 0) return 0;
    const limits = grants.map(
      (grant) => grant.constraints.maxAttachmentBytes ?? defaultBytes,
    );
    return Math.min(...limits);
  }

  private matchingGrants(
    auth: MobileAuthContext,
    capability: "sessions.send" | "sessions.interrupt" | "files.upload",
    target: ComposerAuthorizationTarget,
  ): readonly StoredMobileGrant[] {
    if (!auth.grants.includes(capability)) return [];
    const repository = this.identityRepository;
    if (!repository) return [];
    const device = repository.findDeviceById(auth.deviceId);
    if (
      !device ||
      device.userId !== auth.userId ||
      device.status !== "active"
    ) {
      return [];
    }
    const activeGrants = repository.listActiveGrants(
      auth.deviceId,
      auth.userId,
    );
    const currentRevision = activeGrants.reduce(
      (maximum, grant) => Math.max(maximum, grant.grantRevision),
      0,
    );
    if (currentRevision <= 0 || String(currentRevision) !== auth.grantRevision) {
      return [];
    }
    const now = this.now();
    const authScopes = (auth.grantScopes ?? []).filter(
      (scope) =>
        scope.capability === capability &&
        resourceAllowed(capability, scope, target) &&
        notExpired(scope, now),
    );
    if (authScopes.length === 0) return [];
    return activeGrants.filter(
      (grant) =>
        grant.capability === capability &&
        grant.revokedAt === null &&
        resourceAllowed(capability, grant, target) &&
        notExpired(grant, now),
    );
  }
}

function resourceAllowed(
  capability: MobileCapability,
  grant: Pick<StoredMobileGrant, "resource"> | Pick<MobileAuthGrantScope, "resource">,
  target: ComposerAuthorizationTarget,
): boolean {
  if (capability === "sessions.send" || capability === "sessions.interrupt") {
    return (
      grant.resource.kind === "conversation" &&
      grant.resource.id === target.sessionId
    );
  }
  if (capability === "files.upload") {
    return (
      (grant.resource.kind === "workspace" &&
        grant.resource.id === target.workspaceId) ||
      (grant.resource.kind === "conversation" &&
        grant.resource.id === target.sessionId)
    );
  }
  return false;
}

function notExpired(
  grant: Pick<StoredMobileGrant, "constraints"> | Pick<MobileAuthGrantScope, "constraints">,
  now: number,
): boolean {
  const expiresAt = grant.constraints.expiresAt;
  return expiresAt === undefined || expiresAt > now;
}
