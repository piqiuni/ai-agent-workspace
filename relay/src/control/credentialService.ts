import type { RelayJoinAuthRequest } from "../authorizer.js";
import { isValidRelayRouteId, type RelayPeerRole } from "../protocol.js";
import type { AccessMetadataTrail, AuditAppendInput } from "./audit.js";
import { TokenBucketRateLimiter } from "./rateLimiter.js";
import { pruneRouteCredentials } from "./retention.js";
import type {
  AccessMetadataRecord,
  CredentialRevokedReason,
  IssuedJoinCredential,
  IssueCredentialOptions,
  JoinCounters,
  JoinDenyReason,
  PublicJoinCredentialView,
  PublicJoinDecision,
  PublicPolicyConfig,
  PublicRetentionPolicy,
  StoredAccount,
  StoredDevice,
  StoredJoinCredential,
  StoredRoute,
} from "./types.js";
import {
  generateCredentialId,
  generateJoinToken,
  hashJoinCredentialBytes,
  isPeerRole,
  isRecord,
  assertExactKeys,
  resolveCredentialTtl,
  sha256DomainHex,
  timingSafeHexEqual,
  validateCredentialBytes,
  validatePeerRole,
  PublicRelayError,
} from "./validation.js";

const JOIN_DENY_REASONS: readonly JoinDenyReason[] = [
  "invalid_request",
  "unknown_route",
  "account_inactive",
  "route_inactive",
  "device_inactive",
  "credential_invalid",
  "credential_expired",
  "credential_reused",
  "credential_revoked",
  "rate_limited",
  "internal_error",
];

interface MutableJoinCounters {
  allowed: number;
  denied: Record<JoinDenyReason, number>;
}

function freshJoinCounters(): MutableJoinCounters {
  const denied = {} as Record<JoinDenyReason, number>;
  for (const reason of JOIN_DENY_REASONS) denied[reason] = 0;
  return { allowed: 0, denied };
}

export interface CredentialServiceDependencies {
  readonly now: () => number;
  readonly policy: PublicPolicyConfig;
  readonly retention: PublicRetentionPolicy;
  readonly accounts: () => Map<string, StoredAccount>;
  readonly devices: () => Map<string, StoredDevice>;
  readonly routes: () => Map<string, StoredRoute>;
  readonly credentials: () => Map<string, StoredJoinCredential>;
  readonly credentialsByRoute: () => Map<string, string[]>;
  readonly access: () => AccessMetadataTrail;
  readonly ipJoinLimiter: TokenBucketRateLimiter;
  readonly accountJoinLimiters: Map<string, TokenBucketRateLimiter>;
  readonly credentialIssueLimiters: Map<string, TokenBucketRateLimiter>;
  readonly transaction: <T>(operation: () => T) => T;
  readonly appendAudit: (input: AuditAppendInput) => void;
  readonly reference: (domain: "account" | "credential" | "route", value: string) => string;
  readonly clientRef: (remoteAddress: string | null) => string;
}

export function joinCredentialView(
  credential: StoredJoinCredential,
  now: number,
): PublicJoinCredentialView {
  const status =
    credential.revokedAt !== null
      ? "revoked"
      : credential.expiresAt <= now
        ? "expired"
        : credential.usedAt !== null
          ? "used"
          : "active";
  return Object.freeze({
    credentialId: credential.credentialId,
    routeId: credential.routeId,
    role: credential.role,
    deviceId: credential.deviceId,
    status,
    createdAt: credential.createdAt,
    expiresAt: credential.expiresAt,
    usedAt: credential.usedAt,
    revokedAt: credential.revokedAt,
    revokedReason: credential.revokedReason,
  });
}

export class CredentialService {
  readonly #deps: CredentialServiceDependencies;
  readonly #joinCounters: MutableJoinCounters = freshJoinCounters();

  constructor(deps: CredentialServiceDependencies) {
    this.#deps = deps;
  }

  issue(
    accountId: string,
    routeId: string,
    roleInput: RelayPeerRole,
    options?: IssueCredentialOptions,
  ): IssuedJoinCredential {
    const account = this.#requireActiveAccount(accountId);
    const now = this.#deps.now();
    const route = this.#requireUsableRoute(accountId, routeId, now);
    const role = validatePeerRole(roleInput);
    const deviceId = role === "gateway" ? route.gatewayDeviceId : route.mobileDeviceId;
    const device = this.#deps.devices().get(deviceId);
    if (!device || device.accountId !== accountId) {
      throw new PublicRelayError("not_found", "device was not found");
    }
    if (device.status !== "active") {
      throw new PublicRelayError("device_inactive", "route device is revoked");
    }
    if (options !== undefined && isRecord(options)) {
      assertExactKeys(options, [], ["ttlMs"], "credentialOptions");
    }
    const ttlMs = resolveCredentialTtl(options, this.#deps.policy);
    this.#consumeIssueBudget(account, now);
    this.#assertCapacity(route.routeId, role, now);
    const credential = this.#newCredential(accountId, route, role, deviceId, ttlMs, now);
    const token = generateJoinToken();
    const withToken = this.#freezeCredential(credential, token);
    return this.#deps.transaction(() => {
      pruneRouteCredentials(
        this.#deps.credentials(),
        this.#deps.credentialsByRoute(),
        route.routeId,
        now,
        this.#deps.retention.credentialTombstoneRetentionMs,
      );
      const routeCredentials = this.#deps.credentialsByRoute().get(route.routeId) ?? [];
      if (routeCredentials.length >= this.#deps.policy.maxCredentialRecordsPerRoute) {
        throw new PublicRelayError("capacity_exceeded", "credential record capacity reached");
      }
      this.#deps.credentials().set(withToken.credentialId, withToken);
      routeCredentials.push(withToken.credentialId);
      this.#deps.credentialsByRoute().set(route.routeId, routeCredentials);
      this.#deps.appendAudit({
        timestamp: now,
        accountId,
        actor: "account",
        action: "credential_issued",
        result: "success",
        resourceType: "join_credential",
        resourceRef: this.#deps.reference("credential", withToken.credentialId),
        role,
      });
      return Object.freeze({ ...joinCredentialView(withToken, now), token });
    });
  }

  rotate(
    accountId: string,
    routeId: string,
    roleInput: RelayPeerRole,
    options?: IssueCredentialOptions,
  ): IssuedJoinCredential {
    const account = this.#requireActiveAccount(accountId);
    const now = this.#deps.now();
    const route = this.#requireUsableRoute(accountId, routeId, now);
    const role = validatePeerRole(roleInput);
    const deviceId = role === "gateway" ? route.gatewayDeviceId : route.mobileDeviceId;
    const device = this.#deps.devices().get(deviceId);
    if (!device || device.accountId !== accountId) {
      throw new PublicRelayError("not_found", "device was not found");
    }
    if (device.status !== "active") {
      throw new PublicRelayError("device_inactive", "route device is revoked");
    }
    if (options !== undefined && isRecord(options)) {
      assertExactKeys(options, [], ["ttlMs"], "credentialOptions");
    }
    const ttlMs = resolveCredentialTtl(options, this.#deps.policy);
    this.#consumeIssueBudget(account, now);
    const credential = this.#newCredential(accountId, route, role, deviceId, ttlMs, now);
    const token = generateJoinToken();
    const withToken = this.#freezeCredential(credential, token);
    return this.#deps.transaction(() => {
      pruneRouteCredentials(
        this.#deps.credentials(),
        this.#deps.credentialsByRoute(),
        route.routeId,
        now,
        this.#deps.retention.credentialTombstoneRetentionMs,
      );
      const routeCredentials = this.#deps.credentialsByRoute().get(route.routeId) ?? [];
      if (routeCredentials.length >= this.#deps.policy.maxCredentialRecordsPerRoute) {
        throw new PublicRelayError("capacity_exceeded", "credential record capacity reached");
      }
      for (const id of [...routeCredentials]) {
        const current = this.#deps.credentials().get(id);
        if (
          current &&
          current.role === role &&
          current.revokedAt === null &&
          current.usedAt === null &&
          current.expiresAt > now
        ) {
          this.#revokeRecord(current, "rotated", now, false);
        }
      }
      this.#deps.credentials().set(withToken.credentialId, withToken);
      routeCredentials.push(withToken.credentialId);
      this.#deps.credentialsByRoute().set(route.routeId, routeCredentials);
      this.#deps.appendAudit({
        timestamp: now,
        accountId,
        actor: "account",
        action: "credential_rotated",
        result: "success",
        resourceType: "join_credential",
        resourceRef: this.#deps.reference("credential", withToken.credentialId),
        role,
      });
      return Object.freeze({ ...joinCredentialView(withToken, now), token });
    });
  }

  revoke(accountId: string, credentialId: string): PublicJoinCredentialView {
    const credential = this.#deps.credentials().get(credentialId);
    if (!credential || credential.accountId !== accountId) {
      throw new PublicRelayError("not_found", "credential was not found");
    }
    const now = this.#deps.now();
    if (credential.revokedAt !== null) return joinCredentialView(credential, now);
    return this.#deps.transaction(() => {
      this.#revokeRecord(credential, "account_action", now, true);
      return joinCredentialView(this.#deps.credentials().get(credentialId) ?? credential, now);
    });
  }

  list(accountId: string, routeId?: string): readonly PublicJoinCredentialView[] {
    if (!this.#deps.accounts().has(accountId)) {
      throw new PublicRelayError("not_found", "account was not found");
    }
    if (routeId !== undefined) {
      const route = this.#deps.routes().get(routeId);
      if (!route || route.accountId !== accountId) {
        throw new PublicRelayError("not_found", "route was not found");
      }
    }
    const now = this.#deps.now();
    return Object.freeze(
      [...this.#deps.credentials().values()]
        .filter(
          (credential) =>
            credential.accountId === accountId &&
            (routeId === undefined || credential.routeId === routeId),
        )
        .sort((left, right) => right.createdAt - left.createdAt)
        .map((credential) => joinCredentialView(credential, now)),
    );
  }

  revokeActiveForRoute(routeId: string, reason: CredentialRevokedReason, now: number): void {
    for (const id of [...(this.#deps.credentialsByRoute().get(routeId) ?? [])]) {
      const credential = this.#deps.credentials().get(id);
      if (credential && credential.revokedAt === null) {
        this.#revokeRecord(credential, reason, now, true);
      }
    }
  }

  revokeActiveForDevice(
    deviceId: string,
    reason: CredentialRevokedReason,
    now: number,
  ): void {
    for (const credential of [...this.#deps.credentials().values()]) {
      if (credential.deviceId === deviceId && credential.revokedAt === null) {
        this.#revokeRecord(credential, reason, now, true);
      }
    }
  }

  authorizeJoin(request: RelayJoinAuthRequest): PublicJoinDecision {
    const now = this.#deps.now();
    const validRole = isPeerRole(request.role);
    const role = validRole ? request.role : "gateway";
    const clientRef = this.#deps.clientRef(request.remoteAddress);
    if (
      !validRole ||
      typeof request.routeId !== "string" ||
      !isValidRelayRouteId(request.routeId) ||
      !Buffer.isBuffer(request.credential) ||
      !validateCredentialBytes(request.credential)
    ) {
      return this.#deny(now, clientRef, null, null, role, "invalid_request");
    }
    const ipDecision = this.#deps.ipJoinLimiter.consume(clientRef, now);
    if (!ipDecision.allowed) {
      return this.#deny(
        now,
        clientRef,
        null,
        this.#deps.reference("route", request.routeId),
        role,
        "rate_limited",
        ipDecision.retryAfterMs,
      );
    }
    const routeRef = this.#deps.reference("route", request.routeId);
    const route = this.#deps.routes().get(request.routeId);
    if (!route) return this.#deny(now, clientRef, null, routeRef, role, "unknown_route");
    const account = this.#deps.accounts().get(route.accountId);
    if (!account) return this.#deny(now, clientRef, null, routeRef, role, "account_inactive");
    const accountRef = this.#deps.reference("account", account.accountId);
    let limiter = this.#deps.accountJoinLimiters.get(account.accountId);
    if (!limiter) {
      limiter = new TokenBucketRateLimiter(
        account.quotas.maxJoinAttemptsPerWindow,
        this.#deps.policy.rateWindowMs,
        1,
      );
      this.#deps.accountJoinLimiters.set(account.accountId, limiter);
    }
    const accountLimit = limiter.consume(account.accountId, now);
    if (!accountLimit.allowed) {
      return this.#deny(
        now,
        clientRef,
        accountRef,
        routeRef,
        role,
        "rate_limited",
        accountLimit.retryAfterMs,
      );
    }
    const suppliedHash = hashJoinCredentialBytes(request.credential);
    let matched: StoredJoinCredential | null = null;
    for (const id of this.#deps.credentialsByRoute().get(route.routeId) ?? []) {
      const credential = this.#deps.credentials().get(id);
      if (
        credential &&
        credential.role === role &&
        timingSafeHexEqual(credential.tokenSha256, suppliedHash) &&
        matched === null
      ) {
        matched = credential;
      }
    }
    if (account.status !== "active") {
      return this.#deny(now, clientRef, accountRef, routeRef, role, "account_inactive");
    }
    if (route.status !== "active" || (route.expiresAt !== null && route.expiresAt <= now)) {
      return this.#deny(now, clientRef, accountRef, routeRef, role, "route_inactive");
    }
    const deviceId = role === "gateway" ? route.gatewayDeviceId : route.mobileDeviceId;
    const device = this.#deps.devices().get(deviceId);
    if (!device || device.status !== "active") {
      return this.#deny(now, clientRef, accountRef, routeRef, role, "device_inactive");
    }
    if (!matched) {
      return this.#deny(now, clientRef, accountRef, routeRef, role, "credential_invalid");
    }
    if (matched.revokedAt !== null) {
      return this.#deny(now, clientRef, accountRef, routeRef, role, "credential_revoked");
    }
    if (matched.expiresAt <= now) {
      return this.#deny(now, clientRef, accountRef, routeRef, role, "credential_expired");
    }
    if (matched.usedAt !== null) {
      return this.#deny(now, clientRef, accountRef, routeRef, role, "credential_reused");
    }
    try {
      this.#deps.transaction(() => {
        const used: StoredJoinCredential = Object.freeze({ ...matched!, usedAt: now });
        this.#deps.credentials().set(used.credentialId, used);
        this.#recordAccess(now, clientRef, accountRef, routeRef, role, "allowed", null);
      });
    } catch {
      this.#joinCounters.denied.internal_error += 1;
      this.#recordAccess(now, clientRef, accountRef, routeRef, role, "denied", "internal_error");
      return Object.freeze({ allowed: false, reason: "internal_error" });
    }
    this.#joinCounters.allowed += 1;
    return Object.freeze({ allowed: true });
  }

  joinCounters(): JoinCounters {
    return Object.freeze({
      allowed: this.#joinCounters.allowed,
      denied: Object.freeze({ ...this.#joinCounters.denied }),
    });
  }

  #requireActiveAccount(accountId: string): StoredAccount {
    const account = this.#deps.accounts().get(accountId);
    if (!account) throw new PublicRelayError("not_found", "account was not found");
    if (account.status !== "active") {
      throw new PublicRelayError("account_inactive", "account is not active");
    }
    return account;
  }

  #requireUsableRoute(accountId: string, routeId: string, now: number): StoredRoute {
    const route = this.#deps.routes().get(routeId);
    if (!route || route.accountId !== accountId) {
      throw new PublicRelayError("not_found", "route was not found");
    }
    if (route.status !== "active" || (route.expiresAt !== null && route.expiresAt <= now)) {
      throw new PublicRelayError("route_inactive", "route is not active");
    }
    return route;
  }

  #consumeIssueBudget(account: StoredAccount, now: number): void {
    let limiter = this.#deps.credentialIssueLimiters.get(account.accountId);
    if (!limiter) {
      limiter = new TokenBucketRateLimiter(
        account.quotas.maxCredentialIssuesPerWindow,
        this.#deps.policy.rateWindowMs,
        1,
      );
      this.#deps.credentialIssueLimiters.set(account.accountId, limiter);
    }
    const decision = limiter.consume(account.accountId, now);
    if (!decision.allowed) {
      throw new PublicRelayError("rate_limited", "credential issuance is rate limited", {
        retryAfterMs: decision.retryAfterMs,
      });
    }
  }

  #assertCapacity(routeId: string, role: RelayPeerRole, now: number): void {
    let active = 0;
    let earliestExpiry: number | null = null;
    for (const id of this.#deps.credentialsByRoute().get(routeId) ?? []) {
      const credential = this.#deps.credentials().get(id);
      if (
        credential &&
        credential.role === role &&
        credential.revokedAt === null &&
        credential.usedAt === null &&
        credential.expiresAt > now
      ) {
        active += 1;
        if (earliestExpiry === null || credential.expiresAt < earliestExpiry) {
          earliestExpiry = credential.expiresAt;
        }
      }
    }
    if (active >= this.#deps.policy.maxActiveCredentialsPerRoute) {
      throw new PublicRelayError("capacity_exceeded", "active credential capacity reached", {
        retryAfterMs: earliestExpiry === null ? null : Math.max(1, earliestExpiry - now),
      });
    }
  }

  #newCredential(
    accountId: string,
    route: StoredRoute,
    role: RelayPeerRole,
    deviceId: string,
    ttlMs: number,
    now: number,
  ): StoredJoinCredential {
    let credentialId = generateCredentialId();
    for (let attempt = 0; this.#deps.credentials().has(credentialId) && attempt < 8; attempt += 1) {
      credentialId = generateCredentialId();
    }
    return Object.freeze({
      credentialId,
      routeId: route.routeId,
      accountId,
      role,
      deviceId,
      tokenSha256: sha256DomainHex("sovrel-relay-pending-v1", credentialId),
      createdAt: now,
      expiresAt: now + ttlMs,
      usedAt: null,
      revokedAt: null,
      revokedReason: null,
    });
  }

  #freezeCredential(credential: StoredJoinCredential, token: string): StoredJoinCredential {
    return Object.freeze({
      ...credential,
      tokenSha256: hashJoinCredentialBytes(Buffer.from(token, "utf8")),
    });
  }

  #revokeRecord(
    credential: StoredJoinCredential,
    reason: CredentialRevokedReason,
    now: number,
    audit: boolean,
  ): void {
    if (credential.revokedAt !== null) return;
    const revoked: StoredJoinCredential = Object.freeze({
      ...credential,
      revokedAt: now,
      revokedReason: reason,
    });
    this.#deps.credentials().set(credential.credentialId, revoked);
    if (audit) {
      this.#deps.appendAudit({
        timestamp: now,
        accountId: credential.accountId,
        actor: "account",
        action: "credential_revoked",
        result: "success",
        resourceType: "join_credential",
        resourceRef: this.#deps.reference("credential", credential.credentialId),
        role: credential.role,
        reason,
      });
    }
  }

  #deny(
    now: number,
    clientRef: string,
    accountRef: string | null,
    routeRef: string | null,
    role: RelayPeerRole,
    reason: JoinDenyReason,
    retryAfterMs?: number,
  ): PublicJoinDecision {
    this.#joinCounters.denied[reason] += 1;
    this.#recordAccess(now, clientRef, accountRef, routeRef, role, "denied", reason);
    return Object.freeze({
      allowed: false,
      reason,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    });
  }

  #recordAccess(
    now: number,
    clientRef: string,
    accountRef: string | null,
    routeRef: string | null,
    role: RelayPeerRole,
    outcome: "allowed" | "denied",
    reason: JoinDenyReason | null,
  ): void {
    const record: AccessMetadataRecord = Object.freeze({
      timestamp: now,
      expiresAt: now + this.#deps.retention.accessMetadataRetentionMs,
      ipRef: clientRef,
      accountRef,
      routeRef,
      role,
      outcome,
      reason,
    });
    this.#deps.access().record(record);
  }
}
