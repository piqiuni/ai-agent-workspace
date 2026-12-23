import crypto from "node:crypto";

import {
  deviceKeyFingerprint,
  parseDevicePublicBundle,
  verifyEd25519Signature,
} from "../../../deviceTranscript.js";
import { normalizeMobileGrants } from "../../identity/capabilities.js";
import { canonicalJson } from "../../identity/canonical.js";
import { mobilePairingBootstrapDigest } from "../../identity/pairingProbe.js";
import { buildMobilePairingTranscript } from "../../identity/transcript.js";
import type { MobileDeviceRecord, MobileRoute } from "../../identity/types.js";
import {
  hashMobilePairingCode,
  mobilePairingCodeHashMatches,
  validateMobilePairingBootstrap,
  validateSignedRequestTime,
} from "../../identity/validation.js";
import {
  ensureSshAuthorizedKeySchema,
  SshAuthorizedKeyProvisionerError,
  type ResolvedAuthorizedKeyBinding,
  type SshAuthorizedKeyBindingInput,
  type SshAuthorizedKeyBindingView,
  type SshAuthorizedKeyProofPayload,
  type SshAuthorizedKeyProvisionerOptions,
  type SshDeviceAuthorizedKeyRequest,
  type SshOwnerAuthorizedKeyRequest,
  type SshPairingAuthorizedKeyRequest,
} from "./contracts.js";
import {
  renderAuthorizedKeyBindingLine,
  sshAuthorizedKeyProofTranscript,
  sshAuthorizedKeyRouteId,
  sshPublicKeyFingerprint,
  validateAuthorizedKeysPath,
} from "./helpers.js";
import { SshAuthorizedKeyLedger } from "./ledger.js";
import { assertVerifiedSshDirectPolicy, sshRouteMatchesPolicy } from "../policy.js";

const DEVICE_ID = /^dev:v1:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const GATEWAY_ID = /^gw:v1:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ROUTE_HANDLE = /^sshroute:v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const KEY_HANDLE = /^sshkey:v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const NONCE = /^[A-Za-z0-9_-]{43}$/;
const SIGNATURE = /^[A-Za-z0-9_-]{86}$/;

export class SshAuthorizedKeyProvisioner {
  readonly #options: SshAuthorizedKeyProvisionerOptions;
  readonly #ledger: SshAuthorizedKeyLedger;
  readonly #now: () => number;
  readonly #randomUUID: () => string;
  #authorizationRevokedHandler:
    | ((input: {
        readonly deviceId: string;
        readonly route: Extract<MobileRoute, { readonly kind: "ssh" }>;
        readonly cause: string;
      }) => Promise<void> | void)
    | null = null;

  constructor(options: SshAuthorizedKeyProvisionerOptions) {
    if (!options || typeof options !== "object") {
      throw new SshAuthorizedKeyProvisionerError("invalid_request", "provisioner options are required");
    }
    if (!GATEWAY_ID.test(options.gatewayId)) {
      throw new SshAuthorizedKeyProvisionerError("invalid_request", "gateway id is invalid");
    }
    if (
      !Number.isSafeInteger(options.gatewayKeyEpoch) ||
      options.gatewayKeyEpoch <= 0 ||
      options.gatewayPublicBundle.gatewayId !== options.gatewayId ||
      options.gatewayPublicBundle.keyEpoch !== options.gatewayKeyEpoch
    ) {
      throw new SshAuthorizedKeyProvisionerError(
        "invalid_request",
        "gateway key epoch or public bundle is invalid",
      );
    }
    assertVerifiedSshDirectPolicy(options.policy, {
      gatewayHttpPort: options.gatewayHttpPort,
      mobileProtocolPort: options.mobileProtocolPort,
    });
    if (options.policy.descriptor.mobileProtocolPort !== options.mobileProtocolPort) {
      throw new SshAuthorizedKeyProvisionerError(
        "invalid_request",
        "policy port does not match the mobile protocol listener",
      );
    }
    ensureSshAuthorizedKeySchema(options.database);
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#randomUUID = options.randomUUID ?? crypto.randomUUID;
    this.#ledger = new SshAuthorizedKeyLedger({
      database: options.database,
      repository: options.repository,
      gatewayId: options.gatewayId,
      gatewayHttpPort: options.gatewayHttpPort,
      mobileProtocolPort: options.mobileProtocolPort,
      policy: options.policy,
      filePath: validateAuthorizedKeysPath(options.authorizedKeysPath),
      now: this.#now,
      randomUUID: this.#randomUUID,
    });
  }

  get authorizedKeysPath(): string {
    return validateAuthorizedKeysPath(this.#options.authorizedKeysPath);
  }

  reconcile(): void {
    this.#ledger.reconcile();
  }

  upsertForPairing(input: SshPairingAuthorizedKeyRequest): SshAuthorizedKeyBindingView {
    const binding = this.#resolvePairingProof(input, "upsert");
    return this.#ledger.upsert(binding, binding.intentId, binding.intentId, {
      restoreRouteRevocation: true,
      actorUserId: binding.userId,
    });
  }

  removeForPairing(input: SshPairingAuthorizedKeyRequest): { readonly removed: number } {
    const binding = this.#resolvePairingProof(input, "remove");
    return this.#ledger.removeExact(binding, "pairing_failed");
  }

  upsertForDevice(input: SshDeviceAuthorizedKeyRequest): SshAuthorizedKeyBindingView {
    if (input.action !== "upsert") {
      throw new SshAuthorizedKeyProvisionerError("invalid_request", "device upsert action is invalid");
    }
    const binding = this.#resolveDeviceProof(input);
    return this.#ledger.upsert(binding, binding.intentId, binding.intentId);
  }

  removeForDevice(input: SshDeviceAuthorizedKeyRequest): { readonly removed: number } {
    if (input.action !== "remove") {
      throw new SshAuthorizedKeyProvisionerError("invalid_request", "device remove action is invalid");
    }
    const binding = this.#resolveDeviceProof(input, { allowInactive: true });
    const result = this.#ledger.removeExact(binding, "revoked", undefined, {
      revokeRoute: true,
      actorUserId: binding.userId,
    });
    this.#options.repository.revokeAllGrants(binding.deviceId, binding.userId, this.#now());
    this.#notifyAuthorizationRevoked(binding.deviceId, binding.route, "device_removed");
    return result;
  }

  cleanupForDevice(input: SshDeviceAuthorizedKeyRequest): { readonly removed: number } {
    if (input.action !== "remove") {
      throw new SshAuthorizedKeyProvisionerError("invalid_request", "device cleanup action is invalid");
    }
    const binding = this.#resolveDeviceProof(input);
    return this.#ledger.removeExact(binding, "staged_cleanup");
  }

  upsertForOwner(input: SshOwnerAuthorizedKeyRequest): SshAuthorizedKeyBindingView {
    const binding = this.#resolveOwnerBinding(input, true);
    return this.#ledger.upsert(
      binding,
      binding.intentId,
      input.operationId ?? `owner-upsert:${this.#randomUUID()}`,
      {
        restoreRouteRevocation: true,
        actorUserId: input.actorUserId,
      },
    );
  }

  removeForOwner(input: SshOwnerAuthorizedKeyRequest): { readonly removed: number } {
    const binding = this.#resolveOwnerBinding(input, false);
    const result = this.#ledger.removeExact(binding, "owner_removed", input.operationId, {
      revokeRoute: true,
      actorUserId: input.actorUserId,
    });
    this.#notifyAuthorizationRevoked(binding.deviceId, binding.route, "owner_removed");
    return result;
  }

  removeRouteForOwner(input: {
    readonly actorUserId: string;
    readonly routeHandle: string;
    readonly operationId?: string;
  }): { readonly removed: number } {
    if (typeof input.actorUserId !== "string" || !input.actorUserId) {
      throw new SshAuthorizedKeyProvisionerError("forbidden", "owner identity is required");
    }
    if (!ROUTE_HANDLE.test(input.routeHandle)) {
      throw new SshAuthorizedKeyProvisionerError("invalid_request", "route handle is invalid");
    }
    const result = this.#ledger.removeRouteForOwner(input);
    for (const revoked of result.revoked) {
      this.#notifyAuthorizationRevoked(revoked.deviceId, revoked.route, "owner_removed");
    }
    return { removed: result.removed };
  }

  setAuthorizationRevokedHandler(
    handler:
      | ((input: {
          readonly deviceId: string;
          readonly route: Extract<MobileRoute, { readonly kind: "ssh" }>;
          readonly cause: string;
        }) => Promise<void> | void)
      | null,
  ): void {
    this.#authorizationRevokedHandler = handler;
  }

  removeIntent(intentId: string, userId: string, reason = "pairing_closed"): number {
    return this.#ledger.removeIntent(intentId, userId, reason);
  }

  removeDevice(deviceId: string, userId?: string, reason = "device_revoked"): number {
    return this.#ledger.removeDevice(deviceId, userId, reason);
  }

  retireSupersededDeviceRoutes(input: {
    readonly deviceId: string;
    readonly userId: string;
    readonly keepIntentId: string;
    readonly reason?: string;
  }): number {
    return this.#ledger.retireSupersededDeviceRoutes({
      ...input,
      reason: input.reason ?? "approval_superseded",
    });
  }

  removeDeviceRoute(deviceId: string, route: MobileRoute, reason = "authorization_revoked"): number {
    return this.#ledger.removeDeviceRoute(deviceId, route, reason);
  }

  assertApprovalReady(requestId: string, userId: string): boolean {
    return this.#ledger.assertApprovalReady(requestId, userId);
  }

  listForOwner(userId: string): SshAuthorizedKeyBindingView[] {
    return this.#ledger.listForOwner(userId);
  }

  isFingerprintActive(deviceId: string, keyFingerprint: string): boolean {
    return this.#ledger.isFingerprintActive(deviceId, keyFingerprint);
  }

  #resolvePairingProof(
    input: SshPairingAuthorizedKeyRequest,
    action: "upsert" | "remove",
  ): ResolvedAuthorizedKeyBinding {
    const now = this.#now();
    const route = this.#validateBindingInput(input);
    const bootstrap = validateMobilePairingBootstrap(
      input.bootstrap,
      action === "upsert" ? now : undefined,
      this.#options.gatewayHttpPort,
    );
    if (
      !bootstrap ||
      bootstrap.gateway.id !== this.#options.gatewayId ||
      bootstrap.gateway.publicBundle.gatewayId !== this.#options.gatewayId ||
      bootstrap.gateway.publicBundle.keyEpoch !== this.#options.gatewayKeyEpoch ||
      canonicalJson(bootstrap.gateway.publicBundle) !==
        canonicalJson(this.#options.gatewayPublicBundle) ||
      canonicalJson(bootstrap.routes) !== canonicalJson(input.bootstrap.routes)
    ) {
      throw new SshAuthorizedKeyProvisionerError(
        "invalid_request",
        "pairing bootstrap is invalid or expired",
        { httpStatus: 403 },
      );
    }
    const bundle = parseDevicePublicBundle(input.devicePublicBundle);
    if (!bundle || bundle.deviceId !== input.deviceId) {
      throw new SshAuthorizedKeyProvisionerError(
        "invalid_request",
        "device public bundle is invalid",
        { httpStatus: 403 },
      );
    }
    if (
      !NONCE.test(input.nonce) ||
      !SIGNATURE.test(input.signature) ||
      !Number.isSafeInteger(input.issuedAt)
    ) {
      throw new SshAuthorizedKeyProvisionerError(
        "invalid_request",
        "pairing proof is invalid",
        { httpStatus: 403 },
      );
    }
    const intent = this.#options.repository.findIntentById(bootstrap.intentId);
    if (
      !intent ||
      intent.gatewayId !== this.#options.gatewayId ||
      intent.gatewayFingerprint !== bootstrap.gateway.keyFingerprint ||
      intent.expiresAt !== bootstrap.expiresAt ||
      canonicalJson(intent.gatewayPublicBundle) !== canonicalJson(bootstrap.gateway.publicBundle) ||
      canonicalJson(intent.routes) !== canonicalJson(bootstrap.routes) ||
      !mobilePairingCodeHashMatches(intent.codeHash, hashMobilePairingCode(bootstrap.pairingCode))
    ) {
      throw new SshAuthorizedKeyProvisionerError(
        "forbidden",
        "pairing proof is not bound to the owner intent",
        { httpStatus: 403 },
      );
    }
    if (
      action === "upsert" &&
      (!["pending", "redeemed"].includes(intent.status) || intent.expiresAt <= now)
    ) {
      throw new SshAuthorizedKeyProvisionerError(
        "forbidden",
        "pairing intent cannot provision an SSH key in its current state",
        { httpStatus: 409 },
      );
    }
    if (
      action === "remove" &&
      !["pending", "redeemed", "burned", "denied", "expired"].includes(intent.status)
    ) {
      throw new SshAuthorizedKeyProvisionerError(
        "forbidden",
        "pairing intent cannot remove this SSH key in its current state",
        { httpStatus: 409 },
      );
    }
    const grants = normalizeMobileGrants(input.requestedGrants);
    if (
      !grants ||
      canonicalJson(grants) !== canonicalJson(intent.requestedGrants) ||
      !validateSignedRequestTime(input.issuedAt, intent.issuedAt, now, intent.expiresAt)
    ) {
      throw new SshAuthorizedKeyProvisionerError(
        "forbidden",
        "pairing proof scope or time is invalid",
        { httpStatus: 403 },
      );
    }
    const deviceFingerprint = deviceKeyFingerprint(bundle);
    const transcript = buildMobilePairingTranscript({
      gatewayId: bootstrap.gateway.id,
      gatewayFingerprint: bootstrap.gateway.keyFingerprint,
      intentId: bootstrap.intentId,
      pairingCodeHash: hashMobilePairingCode(bootstrap.pairingCode),
      deviceBundle: bundle,
      deviceFingerprint,
      grants,
      nonce: input.nonce,
      issuedAt: input.issuedAt,
    });
    if (!verifyEd25519Signature(bundle.ed25519PublicKey, transcript, input.signature)) {
      throw new SshAuthorizedKeyProvisionerError(
        "forbidden",
        "pairing proof signature is invalid",
        { httpStatus: 403 },
      );
    }
    if (!SIGNATURE.test(input.mutationSignature)) {
      throw new SshAuthorizedKeyProvisionerError(
        "forbidden",
        "pairing SSH key mutation proof is invalid",
        { httpStatus: 403 },
      );
    }
    const mutationPayload: SshAuthorizedKeyProofPayload = {
      v: 1,
      type: "mobile-ssh-authorized-key",
      action,
      gatewayId: input.gatewayId,
      deviceId: input.deviceId,
      bootstrapDigest: input.bootstrapDigest,
      route,
      routeHandle: input.routeHandle,
      keyHandle: input.keyHandle,
      publicKey: input.publicKey,
      issuedAt: input.issuedAt,
      nonce: input.nonce,
    };
    if (
      !verifyEd25519Signature(
        bundle.ed25519PublicKey,
        sshAuthorizedKeyProofTranscript(mutationPayload),
        input.mutationSignature,
      )
    ) {
      throw new SshAuthorizedKeyProvisionerError(
        "forbidden",
        "pairing SSH key mutation proof does not match the request",
        { httpStatus: 403 },
      );
    }
    const digest = mobilePairingBootstrapDigest(bootstrap);
    if (digest !== input.bootstrapDigest) {
      throw new SshAuthorizedKeyProvisionerError(
        "invalid_request",
        "bootstrap digest does not match the pairing proof",
        { httpStatus: 400 },
      );
    }
    return this.#makeBinding(input, route, intent.userId, intent.id, digest);
  }

  #resolveDeviceProof(
    input: SshDeviceAuthorizedKeyRequest,
    options: { readonly allowInactive?: boolean } = {},
  ): ResolvedAuthorizedKeyBinding {
    const now = this.#now();
    const route = this.#validateBindingInput(input);
    if (
      !NONCE.test(input.nonce) ||
      !SIGNATURE.test(input.signature) ||
      !Number.isSafeInteger(input.issuedAt) ||
      input.issuedAt > now + 5 * 60_000 ||
      input.issuedAt < now - 5 * 60_000
    ) {
      throw new SshAuthorizedKeyProvisionerError(
        "forbidden",
        "device proof time or shape is invalid",
        { httpStatus: 403 },
      );
    }
    const device = this.#options.repository.findDeviceById(input.deviceId);
    if (!device || (device.status !== "active" && options.allowInactive !== true)) {
      throw new SshAuthorizedKeyProvisionerError(
        "forbidden",
        "device is not active",
        { httpStatus: 403 },
      );
    }
    const payload: SshAuthorizedKeyProofPayload = {
      v: 1,
      type: "mobile-ssh-authorized-key",
      action: input.action,
      gatewayId: input.gatewayId,
      deviceId: input.deviceId,
      bootstrapDigest: input.bootstrapDigest,
      route,
      routeHandle: input.routeHandle,
      keyHandle: input.keyHandle,
      publicKey: input.publicKey,
      issuedAt: input.issuedAt,
      nonce: input.nonce,
    };
    if (
      !verifyEd25519Signature(
        device.publicBundle.ed25519PublicKey,
        sshAuthorizedKeyProofTranscript(payload),
        input.signature,
      )
    ) {
      throw new SshAuthorizedKeyProvisionerError(
        "forbidden",
        "device proof signature is invalid",
        { httpStatus: 403 },
      );
    }
    const approved = this.#approvedIntentForDevice(
      device.id,
      device.userId,
      route,
      input.bootstrapDigest,
    );
    if (!approved) {
      throw new SshAuthorizedKeyProvisionerError(
        "forbidden",
        "device proof is not bound to an approved route and bootstrap",
        { httpStatus: 403 },
      );
    }
    if (input.action === "upsert") this.#requireCurrentGrants(device);
    return this.#makeBinding(input, route, device.userId, approved.id, input.bootstrapDigest);
  }

  #resolveOwnerBinding(
    input: SshOwnerAuthorizedKeyRequest,
    requireActive: boolean,
  ): ResolvedAuthorizedKeyBinding {
    if (typeof input.actorUserId !== "string" || !input.actorUserId) {
      throw new SshAuthorizedKeyProvisionerError("forbidden", "owner identity is required");
    }
    const route = this.#validateBindingInput(input);
    const device = this.#options.repository.findDeviceById(input.deviceId);
    if (!device || device.userId !== input.actorUserId) {
      throw new SshAuthorizedKeyProvisionerError(
        "not_found",
        "mobile device was not found for this owner",
      );
    }
    if (requireActive && device.status !== "active") {
      throw new SshAuthorizedKeyProvisionerError(
        "forbidden",
        "mobile device is not active",
      );
    }
    const approved = this.#approvedIntentForDevice(
      device.id,
      device.userId,
      route,
      input.bootstrapDigest,
    );
    if (!approved) {
      throw new SshAuthorizedKeyProvisionerError(
        "forbidden",
        "route or bootstrap is not approved for this device",
        { httpStatus: 403 },
      );
    }
    if (requireActive) this.#requireCurrentGrants(device);
    return this.#makeBinding(input, route, device.userId, approved.id, input.bootstrapDigest);
  }

  #approvedIntentForDevice(
    deviceId: string,
    userId: string,
    route: Extract<MobileRoute, { readonly kind: "ssh" }>,
    bootstrapDigest: string,
  ): { readonly id: string } | null {
    const rows = this.#options.database.prepare(
      `SELECT request.intent_id
       FROM mobile_pairing_requests AS request
       JOIN mobile_pairing_intents AS intent ON intent.id = request.intent_id
       WHERE request.device_id = ? AND request.user_id = ? AND request.status = 'approved'
       ORDER BY request.decided_at DESC LIMIT 8`,
    ).all(deviceId, userId) as Array<{ readonly intent_id?: unknown }>;
    for (const row of rows) {
      if (typeof row.intent_id !== "string") continue;
      const intent = this.#options.repository.findIntentById(row.intent_id);
      if (
        intent &&
        intent.gatewayId === this.#options.gatewayId &&
        canonicalJson(intent.gatewayPublicBundle) ===
          canonicalJson(this.#options.gatewayPublicBundle) &&
        intent.routes.some(
          (candidate) =>
            candidate.kind === "ssh" && canonicalJson(candidate) === canonicalJson(route),
        ) &&
        this.#knownBootstrapDigest(deviceId, userId, intent.id, route, bootstrapDigest)
      ) {
        return { id: intent.id };
      }
    }
    return null;
  }

  #knownBootstrapDigest(
    deviceId: string,
    userId: string,
    intentId: string,
    route: Extract<MobileRoute, { readonly kind: "ssh" }>,
    digest: string,
  ): boolean {
    const routeId = sshAuthorizedKeyRouteId(route, this.#options.policy);
    const row = this.#options.database.prepare(
      `SELECT 1 AS found FROM mobile_ssh_pairing_bindings
       WHERE device_id = ? AND intent_id = ? AND user_id = ? AND gateway_id = ?
         AND bootstrap_digest = ? AND host_key_fingerprint = ? AND mobile_protocol_port = ?
       UNION ALL
       SELECT 1 AS found FROM mobile_ssh_authorized_keys
       WHERE device_id = ? AND user_id = ? AND intent_id = ? AND gateway_id = ?
         AND route_id = ? AND bootstrap_digest = ?
         AND status IN ('upsert_pending', 'active') LIMIT 1`,
    ).get(
      deviceId,
      intentId,
      userId,
      this.#options.gatewayId,
      digest,
      route.hostKeyFingerprint,
      route.mobileProtocolPort,
      deviceId,
      userId,
      intentId,
      this.#options.gatewayId,
      routeId,
      digest,
    );
    return Boolean(row);
  }

  #requireCurrentGrants(device: MobileDeviceRecord): void {
    const now = this.#now();
    const grants = this.#options.repository.listActiveGrants(device.id, device.userId);
    if (
      grants.length === 0 ||
      !grants.some((grant) => {
        const expiresAt = grant.constraints.expiresAt;
        return expiresAt === undefined || expiresAt > now;
      })
    ) {
      throw new SshAuthorizedKeyProvisionerError(
        "forbidden",
        "device has no current active grants",
        { httpStatus: 403 },
      );
    }
  }

  #notifyAuthorizationRevoked(
    deviceId: string,
    route: Extract<MobileRoute, { readonly kind: "ssh" }>,
    cause: string,
  ): void {
    const handler = this.#authorizationRevokedHandler;
    if (!handler) return;
    try {
      void Promise.resolve(handler({ deviceId, route, cause })).catch(() => {});
    } catch {
      // The ledger retains the revocation even if live-session teardown fails.
    }
  }

  #validateBindingInput(
    input: SshAuthorizedKeyBindingInput,
  ): Extract<MobileRoute, { readonly kind: "ssh" }> {
    if (
      !input ||
      input.gatewayId !== this.#options.gatewayId ||
      !DEVICE_ID.test(input.deviceId) ||
      !DIGEST.test(input.bootstrapDigest) ||
      !ROUTE_HANDLE.test(input.routeHandle) ||
      !KEY_HANDLE.test(input.keyHandle) ||
      !input.route ||
      input.route.kind !== "ssh" ||
      !sshRouteMatchesPolicy(input.route, this.#options.policy) ||
      input.route.mobileProtocolPort !== this.#options.mobileProtocolPort
    ) {
      throw new SshAuthorizedKeyProvisionerError(
        "invalid_request",
        "SSH authorized key binding is invalid",
      );
    }
    sshPublicKeyFingerprint(input.publicKey);
    return input.route;
  }

  #makeBinding(
    input: SshAuthorizedKeyBindingInput,
    route: Extract<MobileRoute, { readonly kind: "ssh" }>,
    userId: string,
    intentId: string,
    bootstrapDigest: string,
  ): ResolvedAuthorizedKeyBinding {
    const routeId = sshAuthorizedKeyRouteId(route, this.#options.policy);
    const keyFingerprint = sshPublicKeyFingerprint(input.publicKey);
    const line = renderAuthorizedKeyBindingLine({
      gatewayId: input.gatewayId,
      deviceId: input.deviceId,
      bootstrapDigest,
      routeId,
      routeHandle: input.routeHandle,
      keyHandle: input.keyHandle,
      keyFingerprint,
      publicKey: input.publicKey,
    }, this.#options.gatewayHttpPort, this.#options.mobileProtocolPort);
    return Object.freeze({
      gatewayId: input.gatewayId,
      deviceId: input.deviceId,
      userId,
      intentId,
      bootstrapDigest,
      route,
      routeId,
      routeHandle: input.routeHandle,
      keyHandle: input.keyHandle,
      publicKey: input.publicKey,
      keyFingerprint,
      line,
    });
  }
}
