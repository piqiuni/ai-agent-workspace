import type { AuditAppendInput } from "./audit.js";
import { SecretBox, SecretBoxError } from "./secretBox.js";
import type {
  PublicPushCredentialView,
  RegisterPushCredentialInput,
  ResolvedPushCredential,
  StoredAccount,
  StoredDevice,
  StoredPushCredential,
  StoredRoute,
} from "./types.js";
import {
  assertExactKeys,
  generatePushCredentialId,
  hashPushToken,
  isRecord,
  validatePushPlatform,
  validatePushToken,
  PublicRelayError,
} from "./validation.js";

export interface PushStoreDependencies {
  readonly now: () => number;
  readonly accounts: () => Map<string, StoredAccount>;
  readonly devices: () => Map<string, StoredDevice>;
  readonly routes: () => Map<string, StoredRoute>;
  readonly pushCredentials: () => Map<string, StoredPushCredential>;
  readonly secretBox: SecretBox | null;
  readonly appendAudit: (input: AuditAppendInput) => void;
  readonly reference: (domain: "credential", value: string) => string;
  readonly transaction: <T>(operation: () => T) => T;
}

export function pushCredentialView(push: StoredPushCredential): PublicPushCredentialView {
  return Object.freeze({
    credentialId: push.credentialId,
    deviceId: push.deviceId,
    routeId: push.routeId,
    platform: push.platform,
    revision: push.revision,
    status: push.status,
    tokenFingerprint: push.tokenFingerprint,
    tokenHint: push.tokenHint,
    createdAt: push.createdAt,
    updatedAt: push.updatedAt,
    invalidatedAt: push.invalidatedAt,
    invalidatedReason: push.invalidatedReason,
  });
}

function pushKey(accountId: string, deviceId: string, platform: string): string {
  return `${accountId}\0${deviceId}\0${platform}`;
}

export function pushCredentialAad(
  accountId: string,
  deviceId: string,
  platform: string,
  credentialId: string,
): string {
  return `sovrel-relay-public-push-v1\0${accountId}\0${deviceId}\0${platform}\0${credentialId}`;
}

export class PushCredentialStore {
  readonly #deps: PushStoreDependencies;

  constructor(deps: PushStoreDependencies) {
    this.#deps = deps;
  }

  register(accountId: string, input: RegisterPushCredentialInput): PublicPushCredentialView {
    if (!isRecord(input)) throw new PublicRelayError("invalid_request", "push input is required");
    assertExactKeys(input, ["deviceId", "routeId", "platform", "token"], [], "pushCredential");
    if (this.#deps.secretBox === null) {
      throw new PublicRelayError("push_unavailable", "push credential management is disabled");
    }
    const platform = validatePushPlatform(input.platform);
    const token = validatePushToken(input.token);
    if (typeof input.deviceId !== "string") {
      throw new PublicRelayError("not_found", "device was not found");
    }
    const account = this.#deps.accounts().get(accountId);
    if (!account) throw new PublicRelayError("not_found", "account was not found");
    if (account.status !== "active") {
      throw new PublicRelayError("account_inactive", "account is not active");
    }
    const device = this.#deps.devices().get(input.deviceId);
    if (!device || device.accountId !== accountId) {
      throw new PublicRelayError("not_found", "device was not found");
    }
    const route = typeof input.routeId === "string" ? this.#deps.routes().get(input.routeId) : undefined;
    if (!route || route.accountId !== accountId) {
      throw new PublicRelayError("not_found", "route was not found");
    }
    const now = this.#deps.now();
    if (route.status !== "active" || (route.expiresAt !== null && route.expiresAt <= now)) {
      throw new PublicRelayError("route_inactive", "route is not active");
    }
    if (
      device.kind !== "mobile" ||
      device.status !== "active" ||
      route.mobileDeviceId !== device.deviceId
    ) {
      throw new PublicRelayError("device_inactive", "push credential must bind an active mobile route");
    }
    const fingerprint = hashPushToken(token);
    const key = pushKey(accountId, device.deviceId, platform);
    const map = this.#deps.pushCredentials();
    const existing = map.get(key);
    for (const [otherKey, other] of map) {
      if (otherKey !== key && other.status === "active" && other.tokenFingerprint === fingerprint) {
        throw new PublicRelayError("token_already_bound", "push token is already bound");
      }
    }
    if (
      existing?.status === "active" &&
      existing.tokenFingerprint === fingerprint &&
      existing.routeId === route.routeId
    ) {
      return pushCredentialView(existing);
    }
    const credentialId =
      existing?.credentialId ??
      this.#uniqueCredentialId(map);
    const stored: StoredPushCredential = Object.freeze({
      credentialId,
      accountId,
      deviceId: device.deviceId,
      routeId: route.routeId,
      platform,
      revision: (existing?.revision ?? 0) + 1,
      status: "active",
      tokenFingerprint: fingerprint,
      tokenHint: token.length <= 8 ? "****" : `****${token.slice(-4)}`,
      tokenCiphertext: this.#deps.secretBox.encrypt(
        token,
        pushCredentialAad(accountId, device.deviceId, platform, credentialId),
      ),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      invalidatedAt: null,
      invalidatedReason: null,
    });
    return this.#deps.transaction(() => {
      this.#deps.pushCredentials().set(key, stored);
      this.#deps.appendAudit({
        timestamp: now,
        accountId,
        actor: "account",
        action: existing ? "push_credential_rotated" : "push_credential_registered",
        result: "success",
        resourceType: "push_credential",
        resourceRef: this.#deps.reference("credential", credentialId),
        platform,
      });
      return pushCredentialView(stored);
    });
  }

  list(accountId: string): readonly PublicPushCredentialView[] {
    return Object.freeze(
      [...this.#deps.pushCredentials().values()]
        .filter((push) => push.accountId === accountId)
        .sort(
          (left, right) =>
            left.deviceId.localeCompare(right.deviceId) ||
            left.platform.localeCompare(right.platform),
        )
        .map(pushCredentialView),
    );
  }

  revoke(accountId: string, deviceId: string, platformInput: string): PublicPushCredentialView {
    const platform = validatePushPlatform(platformInput);
    const key = pushKey(accountId, deviceId, platform);
    const existing = this.#deps.pushCredentials().get(key);
    if (!existing || existing.accountId !== accountId) {
      throw new PublicRelayError("not_found", "push credential was not found");
    }
    if (existing.status !== "active") return pushCredentialView(existing);
    const now = this.#deps.now();
    return this.#deps.transaction(() => {
      this.invalidate(existing, "account_action", now);
      const updated = this.#deps.pushCredentials().get(key) ?? existing;
      return pushCredentialView(updated);
    });
  }

  resolve(
    accountId: string,
    deviceId: string,
    platformInput: string,
  ): ResolvedPushCredential | null {
    const platform = validatePushPlatform(platformInput);
    if (this.#deps.secretBox === null) return null;
    const account = this.#deps.accounts().get(accountId);
    const device = this.#deps.devices().get(deviceId);
    const push = this.#deps.pushCredentials().get(pushKey(accountId, deviceId, platform));
    if (!account || account.status !== "active" || !device || device.status !== "active") return null;
    if (!push || push.status !== "active") return null;
    const route = this.#deps.routes().get(push.routeId);
    const now = this.#deps.now();
    if (
      !route ||
      route.accountId !== accountId ||
      route.mobileDeviceId !== deviceId ||
      route.status !== "active" ||
      (route.expiresAt !== null && route.expiresAt <= now)
    ) {
      return null;
    }
    try {
      const token = this.#deps.secretBox.decrypt(
        push.tokenCiphertext,
        pushCredentialAad(accountId, deviceId, platform, push.credentialId),
      );
      if (hashPushToken(token) !== push.tokenFingerprint) throw new SecretBoxError();
      return Object.freeze({ token, routeId: push.routeId, revision: push.revision });
    } catch {
      throw new PublicRelayError("internal_error", "push credential could not be resolved");
    }
  }

  invalidate(
    push: StoredPushCredential,
    reason: NonNullable<StoredPushCredential["invalidatedReason"]>,
    now: number,
  ): void {
    if (push.status !== "active") return;
    const updated: StoredPushCredential = Object.freeze({
      ...push,
      status: reason === "invalid_token" ? "invalid" : "revoked",
      updatedAt: now,
      invalidatedAt: now,
      invalidatedReason: reason,
    });
    this.#deps.pushCredentials().set(pushKey(push.accountId, push.deviceId, push.platform), updated);
    this.#deps.appendAudit({
      timestamp: now,
      accountId: push.accountId,
      actor: "account",
      action: "push_credential_invalidated",
      result: "success",
      resourceType: "push_credential",
      resourceRef: this.#deps.reference("credential", push.credentialId),
      platform: push.platform,
      reason,
    });
  }

  invalidateActiveForDevice(
    accountId: string,
    deviceId: string,
    reason: NonNullable<StoredPushCredential["invalidatedReason"]>,
    now: number,
  ): void {
    for (const push of [...this.#deps.pushCredentials().values()]) {
      if (push.accountId === accountId && push.deviceId === deviceId && push.status === "active") {
        this.invalidate(push, reason, now);
      }
    }
  }

  invalidateActiveForRoute(
    routeId: string,
    reason: NonNullable<StoredPushCredential["invalidatedReason"]>,
    now: number,
  ): void {
    for (const push of [...this.#deps.pushCredentials().values()]) {
      if (push.routeId === routeId && push.status === "active") {
        this.invalidate(push, reason, now);
      }
    }
  }

  pruneTombstones(now: number, retentionMs: number): number {
    let pruned = 0;
    for (const [key, push] of [...this.#deps.pushCredentials()]) {
      if (
        push.status !== "active" &&
        push.invalidatedAt !== null &&
        now - push.invalidatedAt >= retentionMs
      ) {
        this.#deps.pushCredentials().delete(key);
        pruned += 1;
      }
    }
    return pruned;
  }

  verifyKeyMaterial(): void {
    const map = this.#deps.pushCredentials();
    if (map.size === 0) return;
    if (this.#deps.secretBox === null) {
      throw new PublicRelayError(
        "state_invalid",
        "state contains push credentials but no key is configured",
      );
    }
    for (const push of map.values()) {
      try {
        const token = this.#deps.secretBox.decrypt(
          push.tokenCiphertext,
          pushCredentialAad(
            push.accountId,
            push.deviceId,
            push.platform,
            push.credentialId,
          ),
        );
        if (hashPushToken(token) !== push.tokenFingerprint) throw new SecretBoxError();
      } catch {
        throw new PublicRelayError("state_invalid", "push credential key does not match snapshot");
      }
    }
  }

  #uniqueCredentialId(map: Map<string, StoredPushCredential>): string {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const candidate = generatePushCredentialId();
      let exists = false;
      for (const push of map.values()) {
        if (push.credentialId === candidate) {
          exists = true;
          break;
        }
      }
      if (!exists) return candidate;
    }
    throw new PublicRelayError("internal_error", "could not allocate a push credential ID");
  }
}
