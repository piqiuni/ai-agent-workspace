import { createHash, timingSafeEqual } from "node:crypto";
import type {
  RelayJoinAuthRequest,
  RelayJoinDecision,
} from "./authorizer.js";
import { isValidRelayRouteId, type RelayPeerRole } from "./protocol.js";
import type {
  SelfHostConfig,
  SelfHostCredentialMode,
} from "./selfHostConfig.js";

const SHA256_HEX = /^[a-f0-9]{64}$/;

export interface HashedJoinGrant {
  readonly routeId: string;
  readonly role: RelayPeerRole;
  readonly credentialSha256: string;
  readonly credentialMode: SelfHostCredentialMode;
  readonly expiresAt?: number | null;
}

interface StoredHashedGrant {
  readonly routeId: string;
  readonly role: RelayPeerRole;
  readonly credentialHash: Buffer;
  readonly credentialMode: SelfHostCredentialMode;
  readonly expiresAt: number | null;
  used: boolean;
}

/**
 * Self-host authorizer for pre-hashed, high-entropy route credentials.
 * Config files therefore never need to contain the reusable join token.
 * A control-plane-backed authorizer remains required for live revocation.
 */
export class HashedJoinTokenAuthorizer {
  readonly #grants: readonly StoredHashedGrant[];
  readonly #now: () => number;

  constructor(grants: readonly HashedJoinGrant[], options: { readonly now?: () => number } = {}) {
    this.#now = options.now ?? Date.now;
    const seen = new Set<string>();
    this.#grants = Object.freeze(
      grants.map((grant) => {
        if (!isValidRelayRouteId(grant.routeId)) {
          throw new TypeError("hashed join grant has invalid route id");
        }
        if (grant.role !== "gateway" && grant.role !== "mobile") {
          throw new TypeError("hashed join grant has invalid role");
        }
        if (!SHA256_HEX.test(grant.credentialSha256)) {
          throw new TypeError("hashed join grant requires a lowercase SHA-256 digest");
        }
        if (grant.credentialMode !== "single-use" && grant.credentialMode !== "reusable") {
          throw new TypeError("hashed join grant has invalid credential mode");
        }
        if (
          grant.expiresAt !== undefined &&
          grant.expiresAt !== null &&
          (!Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= 0)
        ) {
          throw new TypeError("hashed join grant has invalid expiry");
        }
        const dedupeKey = `${grant.routeId}\0${grant.role}\0${grant.credentialSha256}`;
        if (seen.has(dedupeKey)) throw new TypeError("duplicate hashed join grant");
        seen.add(dedupeKey);
        return {
          routeId: grant.routeId,
          role: grant.role,
          credentialHash: Buffer.from(grant.credentialSha256, "hex"),
          credentialMode: grant.credentialMode,
          expiresAt: grant.expiresAt ?? null,
          used: false,
        };
      }),
    );
  }

  hasActiveGrant(): boolean {
    const now = this.#now();
    return this.#grants.some(
      (grant) =>
        (grant.credentialMode === "reusable" || !grant.used) &&
        (grant.expiresAt === null || grant.expiresAt > now),
    );
  }

  authorize(request: RelayJoinAuthRequest): RelayJoinDecision {
    const now = this.#now();
    const suppliedHash = createHash("sha256").update(request.credential).digest();
    let matched: StoredHashedGrant | null = null;

    for (const grant of this.#grants) {
      const sameHash = timingSafeEqual(grant.credentialHash, suppliedHash);
      if (
        sameHash &&
        grant.routeId === request.routeId &&
        grant.role === request.role &&
        (grant.credentialMode === "reusable" || !grant.used) &&
        (grant.expiresAt === null || grant.expiresAt > now)
      ) {
        matched = grant;
      }
    }

    if (!matched) return { allowed: false, outcome: "invalid_credential" };
    if (matched.credentialMode === "single-use") matched.used = true;
    return { allowed: true };
  }
}

export function createSelfHostJoinAuthorizer(
  config: SelfHostConfig,
  options: { readonly now?: () => number } = {},
): HashedJoinTokenAuthorizer {
  const grants: HashedJoinGrant[] = [];
  for (const route of config.routes) {
    for (const role of ["gateway", "mobile"] as const) {
      grants.push({
        routeId: route.routeId,
        role,
        credentialSha256:
          role === "gateway"
            ? route.gatewayCredentialSha256
            : route.mobileCredentialSha256,
        credentialMode: route.credentialMode,
        expiresAt: route.expiresAt,
      });
    }
  }
  return new HashedJoinTokenAuthorizer(grants, options);
}
