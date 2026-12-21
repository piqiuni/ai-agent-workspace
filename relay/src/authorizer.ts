import { createHash, timingSafeEqual } from "node:crypto";
import { isValidRelayRouteId, type RelayPeerRole } from "./protocol.js";

export interface RelayJoinAuthRequest {
  readonly connectionId: string;
  readonly role: RelayPeerRole;
  readonly routeId: string;
  readonly credential: Buffer;
  readonly remoteAddress: string | null;
}

export type RelayJoinDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly outcome: "invalid_credential" | "unavailable";
    };

export type RelayJoinAuthorizer = (
  request: RelayJoinAuthRequest,
) => RelayJoinDecision | Promise<RelayJoinDecision>;

/**
 * The relay does not own accounts or billing. A deployment plugs account,
 * revocation, quota, and join-token policy into this boundary.
 */
export const denyAllJoinAuthorizer: RelayJoinAuthorizer = () => ({
  allowed: false,
  outcome: "invalid_credential",
});

export interface StaticJoinGrant {
  readonly routeId: string;
  readonly credential: string | Uint8Array;
  readonly roles: readonly RelayPeerRole[];
  readonly expiresAt?: number | null;
}

export interface StaticJoinTokenAuthorizerOptions {
  readonly now?: () => number;
  readonly singleUse?: boolean;
}

interface StoredGrant {
  readonly routeId: string;
  readonly credentialHash: Buffer;
  readonly roles: ReadonlySet<RelayPeerRole>;
  readonly expiresAt: number | null;
  used: boolean;
}

/**
 * Explicit in-memory routes for isolated development/tests. Public deployments
 * should replace this with a backed, revocable control-plane authorizer.
 */
export class StaticJoinTokenAuthorizer {
  readonly #grants: StoredGrant[];
  readonly #now: () => number;
  readonly #singleUse: boolean;

  constructor(grants: readonly StaticJoinGrant[], options: StaticJoinTokenAuthorizerOptions = {}) {
    this.#now = options.now ?? Date.now;
    this.#singleUse = options.singleUse ?? true;
    this.#grants = grants.map((grant) => {
      if (!isValidRelayRouteId(grant.routeId)) {
        throw new TypeError("static join grant has invalid route id");
      }
      if (grant.roles.length === 0 || grant.roles.some((role) => role !== "gateway" && role !== "mobile")) {
        throw new TypeError("static join grant has invalid roles");
      }
      const credential = Buffer.from(grant.credential);
      if (credential.byteLength < 16) {
        throw new TypeError("static join credential must contain at least 16 bytes");
      }
      if (grant.expiresAt !== undefined && grant.expiresAt !== null && !Number.isFinite(grant.expiresAt)) {
        throw new TypeError("static join grant has invalid expiry");
      }
      return {
        routeId: grant.routeId,
        credentialHash: createHash("sha256").update(credential).digest(),
        roles: new Set(grant.roles),
        expiresAt: grant.expiresAt ?? null,
        used: false,
      };
    });
  }

  hasActiveGrant(): boolean {
    const now = this.#now();
    return this.#grants.some(
      (grant) =>
        (!this.#singleUse || !grant.used) &&
        (grant.expiresAt === null || grant.expiresAt > now),
    );
  }

  authorize(request: RelayJoinAuthRequest): RelayJoinDecision {
    const now = this.#now();
    const suppliedHash = createHash("sha256").update(request.credential).digest();
    let matched: StoredGrant | null = null;

    for (const grant of this.#grants) {
      const sameHash = timingSafeEqual(grant.credentialHash, suppliedHash);
      if (
        sameHash &&
        grant.routeId === request.routeId &&
        grant.roles.has(request.role) &&
        (!this.#singleUse || !grant.used) &&
        (grant.expiresAt === null || grant.expiresAt > now)
      ) {
        matched = grant;
      }
    }

    if (!matched) return { allowed: false, outcome: "invalid_credential" };
    if (this.#singleUse) matched.used = true;
    return { allowed: true };
  }
}
