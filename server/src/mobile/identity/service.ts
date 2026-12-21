import crypto from "node:crypto";

import {
  deviceKeyFingerprint,
  parseDevicePublicBundle,
  transcriptHash,
  verifyEd25519Signature,
} from "../../deviceTranscript.js";
import {
  grantAllowsAt,
  isMobileCapability,
  isMobileGrantSubset,
  normalizeMobileGrants,
  normalizeMobileResource,
} from "./capabilities.js";
import { resolveMobilePairingRequestId } from "./pairingRequestId.js";
import { probeMobilePairingRequest } from "./pairingProbe.js";
import {
  MobileIdentityRepositoryConflict,
  type MobileIdentityClock,
  type MobileIdentityIdFactory,
  type MobileIdentityRepository,
  type MobileResourceAuthorizer,
} from "./repository.js";
import {
  buildMobilePairingTranscript,
} from "./transcript.js";
import {
  DEFAULT_PAIRING_INTENT_TTL_MS,
  MAX_PAIRING_REPLAY_WINDOW_MS,
  identityOk,
  type MobileCapability,
  type MobileDeviceRecord,
  type MobileGrant,
  type MobileIdentityResult,
  type MobilePairingBootstrap,
  type MobilePairingIntentRecord,
  type MobilePairingRequestRecord,
  type MobileResourceRef,
  type StoredMobileGrant,
} from "./types.js";
import {
  conflictResult,
  defaultClock,
  defaultIds,
  deviceView,
  displayName,
  failure,
  grantSummary,
  requestView,
  validNonce,
  validObjectId,
  validOperationId,
  type ApprovePairingRequestInput,
  type ApprovedMobileDeviceView,
  type AuthorizedMobileGrantView,
  type AuthorizeMobileGrantInput,
  type CreatePairingIntentInput,
  type CreatedPairingIntentView,
  type MobileIdentityServiceOptions,
  type MobilePairingRequestView,
  type MobilePairingProbeView,
  type ProbeMobilePairingRequestInput,
  type RedeemPairingRequestInput,
} from "./serviceSupport.js";
import {
  gatewayKeyFingerprint,
  hashMobilePairingCode,
  isValidMobilePairingCode,
  mobilePairingCodeHashMatches,
  normalizeMobileRoutes,
  parseGatewayPublicBundle,
  validateMobilePairingBootstrap,
  validateSignedRequestTime,
} from "./validation.js";

export type {
  ApprovePairingRequestInput,
  ApprovedMobileDeviceView,
  AuthorizedMobileGrantView,
  AuthorizeMobileGrantInput,
  CreatePairingIntentInput,
  CreatedPairingIntentView,
  MobileIdentityServiceOptions,
  MobilePairingRequestView,
  RedeemPairingRequestInput,
} from "./serviceSupport.js";

export class MobileIdentityService {
  private readonly repository: MobileIdentityRepository;
  private readonly clock: MobileIdentityClock;
  private readonly ids: MobileIdentityIdFactory;
  private readonly resourceAuthorizer: MobileResourceAuthorizer | null;
  private readonly featureEnabled: () => boolean;

  constructor(options: MobileIdentityServiceOptions) {
    this.repository = options.repository;
    this.clock = options.clock ?? defaultClock;
    this.ids = options.ids ?? defaultIds;
    this.resourceAuthorizer = options.resourceAuthorizer ?? null;
    this.featureEnabled = options.featureEnabled ?? (() => false);
  }

  createPairingIntent(
    input: CreatePairingIntentInput,
  ): MobileIdentityResult<CreatedPairingIntentView> {
    if (!this.featureEnabled()) {
      return failure("feature_disabled", "mobile identity is disabled", 404);
    }
    if (!validObjectId(input.userId) || !validOperationId(input.operationId)) {
      return failure("invalid_pairing_request", "invalid owner or operation id", 400);
    }
    const gatewayBundle = parseGatewayPublicBundle(input.gatewayPublicBundle);
    if (!gatewayBundle) {
      return failure("invalid_gateway_bundle", "gateway public bundle is invalid", 400);
    }
    const gatewayDisplayName = displayName(input.gatewayDisplayName);
    if (!gatewayDisplayName) {
      return failure("invalid_gateway_bundle", "gateway display name is invalid", 400);
    }
    const routes = normalizeMobileRoutes(input.routes);
    const requestedGrants = normalizeMobileGrants(input.requestedGrants);
    if (!requestedGrants) {
      return failure("invalid_grant", "requested grants are invalid", 400);
    }
    const code = input.pairingCode ?? crypto.randomBytes(32).toString("base64url");
    if (!isValidMobilePairingCode(code)) {
      return failure("invalid_pairing_code", "pairing code is invalid", 400);
    }
    const ttlMs = input.ttlMs ?? DEFAULT_PAIRING_INTENT_TTL_MS;
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 60_000 || ttlMs > 60 * 60_000) {
      return failure("invalid_pairing_request", "pairing ttl is invalid", 400);
    }
    if (!routes) {
      return failure("invalid_pairing_bootstrap", "pairing routes are invalid", 400);
    }
    const now = this.clock.now();
    if (
      requestedGrants.some(
        (grant) => grant.constraints.expiresAt !== undefined && grant.constraints.expiresAt <= now,
      )
    ) {
      return failure("invalid_constraints", "grant is already expired", 400);
    }
    const fingerprint = gatewayKeyFingerprint(gatewayBundle);
    const intentId = this.ids.next("intent");
    const expiresAt = now + ttlMs;
    const record: MobilePairingIntentRecord = {
      id: intentId,
      userId: input.userId,
      codeHash: hashMobilePairingCode(code),
      gatewayId: gatewayBundle.gatewayId,
      gatewayDisplayName,
      gatewayPublicBundle: gatewayBundle,
      gatewayFingerprint: fingerprint,
      routes,
      requestedGrants,
      issuedAt: now,
      expiresAt,
      status: "pending",
      redeemedAt: null,
      burnedAt: null,
    };

    try {
      const result = this.repository.transaction(() => {
        this.repository.expirePairingState(now, input.userId);
        if (this.repository.findActiveIntentForUser(input.userId, now)) {
          return null;
        }
        this.repository.insertPairingIntent(record);
        this.repository.appendAudit({
          id: this.ids.next("audit"),
          actorUserId: input.userId,
          deviceId: null,
          requestId: null,
          action: "pairing_intent_create",
          summary: {
            gatewayId: gatewayBundle.gatewayId,
            keyFingerprintPrefix: fingerprint.slice(0, 8),
            ...grantSummary(requestedGrants),
          },
          result: "created",
          at: now,
          operationId: input.operationId ?? null,
        });
        return record;
      });
      if (!result) {
        return failure("pairing_intent_active", "a pairing intent is already pending", 409);
      }
    } catch (error) {
      const conflict = conflictResult<CreatedPairingIntentView>(error);
      if (conflict) return conflict;
      throw error;
    }

    const bootstrap: MobilePairingBootstrap = {
      v: "mobile-pairing-v1",
      intentId,
      pairingCode: code,
      expiresAt,
      gateway: {
        id: gatewayBundle.gatewayId,
        displayName: gatewayDisplayName,
        keyFingerprint: fingerprint,
        publicBundle: gatewayBundle,
      },
      routes,
    };
    return identityOk({
      intentId,
      gatewayId: gatewayBundle.gatewayId,
      gatewayFingerprint: fingerprint,
      requestedGrants,
      routes,
      issuedAt: now,
      expiresAt,
      bootstrap,
    });
  }

  redeemPairingRequest(
    input: RedeemPairingRequestInput,
  ): MobileIdentityResult<MobilePairingRequestView> {
    if (!this.featureEnabled()) {
      return failure("feature_disabled", "mobile identity is disabled", 404);
    }
    const now = this.clock.now();
    const bootstrap = validateMobilePairingBootstrap(input.bootstrap);
    if (!bootstrap) {
      return failure("invalid_pairing_bootstrap", "pairing bootstrap is invalid or expired", 400);
    }
    const deviceBundle = parseDevicePublicBundle(input.devicePublicBundle);
    if (!deviceBundle) {
      return failure("invalid_device_bundle", "device public bundle is invalid", 400);
    }
    const requestedGrants = normalizeMobileGrants(input.requestedGrants);
    if (!requestedGrants) {
      return failure("invalid_grant", "requested grants are invalid", 400);
    }
    if (
      requestedGrants.some(
        (grant) => grant.constraints.expiresAt !== undefined && grant.constraints.expiresAt <= now,
      )
    ) {
      return failure("invalid_constraints", "grant is already expired", 400);
    }
    if (!validNonce(input.nonce)) {
      return failure("invalid_pairing_request", "pairing nonce is invalid", 400);
    }
    if (typeof input.issuedAt !== "number" || !Number.isSafeInteger(input.issuedAt)) {
      return failure("invalid_pairing_request", "pairing issuedAt is invalid", 400);
    }
    if (typeof input.signature !== "string") {
      return failure("pairing_signature_invalid", "pairing signature is invalid", 403);
    }
    const nonce = input.nonce;
    const issuedAt = input.issuedAt;
    const signature = input.signature;
    if (input.platform !== undefined && input.platform !== "ios" && input.platform !== "android") {
      return failure("invalid_pairing_request", "device platform is invalid", 400);
    }
    const deviceFingerprint = deviceKeyFingerprint(deviceBundle);
    const label = displayName(
      input.displayLabel,
      `Device ${deviceFingerprint.slice(0, 8)}`,
    );
    if (!label) {
      return failure("invalid_pairing_request", "device label is invalid", 400);
    }

    const codeHash = hashMobilePairingCode(bootstrap.pairingCode);
    const transcript = buildMobilePairingTranscript({
      gatewayId: bootstrap.gateway.id,
      gatewayFingerprint: bootstrap.gateway.keyFingerprint,
      intentId: bootstrap.intentId,
      pairingCodeHash: codeHash,
      deviceBundle,
      deviceFingerprint,
      grants: requestedGrants,
      nonce,
      issuedAt,
    });
    if (!verifyEd25519Signature(deviceBundle.ed25519PublicKey, transcript, signature)) {
      return failure("pairing_signature_invalid", "pairing signature is invalid", 403);
    }
    const pairingTranscriptHash = transcriptHash(transcript);

    try {
      return this.repository.transaction(() => {
        this.repository.expirePairingState(now);
        const intent = this.repository.findIntentById(bootstrap.intentId);
        if (!intent || !mobilePairingCodeHashMatches(intent.codeHash, codeHash)) {
          return failure<MobilePairingRequestView>(
            "invalid_pairing_code",
            "pairing code is invalid",
            403,
          );
        }
        if (
          intent.gatewayId !== bootstrap.gateway.id || intent.gatewayFingerprint !== bootstrap.gateway.keyFingerprint ||
          intent.expiresAt !== bootstrap.expiresAt ||
          JSON.stringify(intent.gatewayPublicBundle) !== JSON.stringify(bootstrap.gateway.publicBundle) ||
          JSON.stringify(intent.routes) !== JSON.stringify(bootstrap.routes)
        ) {
          return failure<MobilePairingRequestView>(
            "invalid_pairing_bootstrap",
            "pairing bootstrap does not match the owner intent",
            400,
          );
        }
        if (intent.status === "expired" || intent.expiresAt <= now) {
          this.repository.markPairingIntentExpired(intent.id, now);
          return failure<MobilePairingRequestView>(
            "pairing_intent_expired",
            "pairing intent has expired",
            409,
          );
        }
        if (!validateSignedRequestTime(issuedAt, intent.issuedAt, now, intent.expiresAt)) {
          return failure<MobilePairingRequestView>(
            "pairing_clock_invalid",
            "pairing request time is outside the allowed window",
            403,
          );
        }
        if (
          this.repository.hasPairingNonceSince(nonce, now - MAX_PAIRING_REPLAY_WINDOW_MS) ||
          this.repository.hasPairingTranscriptSince(
            pairingTranscriptHash,
            now - MAX_PAIRING_REPLAY_WINDOW_MS,
          )
        ) {
          return failure<MobilePairingRequestView>(
            "pairing_replay_detected",
            "pairing request was already seen",
            409,
          );
        }
        const resolvedRequestId = resolveMobilePairingRequestId(
          input.requestId,
          () => this.ids.next("request"),
          (requestId) => this.repository.findPairingRequestById(requestId),
        );
        if (!resolvedRequestId.ok) {
          return failure<MobilePairingRequestView>(resolvedRequestId.code, resolvedRequestId.message, resolvedRequestId.status);
        }
        if (intent.status !== "pending") {
          return failure<MobilePairingRequestView>(
            "pairing_intent_not_pending",
            "pairing intent is no longer pending",
            409,
          );
        }
        if (!this.repository.markPairingIntentRedeemed(intent.id, now)) {
          return failure<MobilePairingRequestView>(
            "pairing_intent_not_pending",
            "pairing intent is no longer pending",
            409,
          );
        }
        const requestId = resolvedRequestId.requestId;
        const record: MobilePairingRequestRecord = {
          id: requestId,
          intentId: intent.id,
          userId: intent.userId,
          deviceId: deviceBundle.deviceId,
          devicePublicBundle: deviceBundle,
          deviceKeyFingerprint: deviceFingerprint,
          displayLabel: label,
          platform: input.platform,
          requestedGrants,
          transcriptHash: pairingTranscriptHash,
          nonce,
          status: "pending_owner_confirmation",
          submittedAt: now,
          decidedAt: null,
        };
        this.repository.insertPairingRequest(record);
        this.repository.appendAudit({
          id: this.ids.next("audit"),
          actorUserId: intent.userId,
          deviceId: deviceBundle.deviceId,
          requestId,
          action: "pairing_request_redeem",
          summary: {
            gatewayId: intent.gatewayId,
            keyFingerprintPrefix: deviceFingerprint.slice(0, 8),
            ...grantSummary(requestedGrants),
          },
          result: "pending_owner_confirmation",
          at: now,
          operationId: null,
        });
        return identityOk(requestView(record, intent));
      });
    } catch (error) {
      const conflict = conflictResult<MobilePairingRequestView>(error);
      if (conflict) return conflict;
      throw error;
    }
  }

  probePairingRequest(input: ProbeMobilePairingRequestInput): MobileIdentityResult<MobilePairingProbeView> {
    return probeMobilePairingRequest({ repository: this.repository, clock: this.clock, featureEnabled: this.featureEnabled }, input);
  }
  listPendingPairingRequests(
    userId: string,
    limit = 50,
  ): MobileIdentityResult<MobilePairingRequestView[]> {
    if (!this.featureEnabled()) {
      return failure("feature_disabled", "mobile identity is disabled", 404);
    }
    if (!validObjectId(userId)) {
      return failure("invalid_pairing_request", "owner id is invalid", 400);
    }
    const now = this.clock.now();
    this.repository.expirePairingState(now, userId);
    const requests = this.repository.listPendingPairingRequests(userId, now, limit);
    const views: MobilePairingRequestView[] = [];
    for (const request of requests) {
      const intent = this.repository.findIntentById(request.intentId);
      if (intent) views.push(requestView(request, intent));
    }
    return identityOk(views);
  }

  approvePairingRequest(
    input: ApprovePairingRequestInput,
  ): MobileIdentityResult<ApprovedMobileDeviceView> {
    if (!this.featureEnabled()) {
      return failure("feature_disabled", "mobile identity is disabled", 404);
    }
    if (!validObjectId(input.actorUserId) || !validOperationId(input.operationId)) {
      return failure("invalid_pairing_request", "invalid owner or operation id", 400);
    }
    const approvedGrants = normalizeMobileGrants(input.approvedGrants);
    if (!approvedGrants) {
      return failure("invalid_grant", "approved grants are invalid", 400);
    }
    const now = this.clock.now();
    if (
      approvedGrants.some(
        (grant) => grant.constraints.expiresAt !== undefined && grant.constraints.expiresAt <= now,
      )
    ) {
      return failure("invalid_constraints", "approved grant is already expired", 400);
    }

    try {
      return this.repository.transaction(() => {
        const request = this.repository.findPairingRequestById(input.requestId);
        if (!request || request.userId !== input.actorUserId) {
          return failure<ApprovedMobileDeviceView>(
            "pairing_request_not_found",
            "pairing request was not found",
            404,
          );
        }
        const intent = this.repository.findIntentById(request.intentId);
        if (!intent || intent.userId !== input.actorUserId) {
          return failure<ApprovedMobileDeviceView>(
            "pairing_request_not_found",
            "pairing request was not found",
            404,
          );
        }
        if (now >= intent.expiresAt) {
          this.repository.decidePairingRequest(
            request.id,
            input.actorUserId,
            "pending_owner_confirmation",
            "expired",
            now,
          );
          this.repository.markPairingIntentExpired(intent.id, now);
          this.repository.appendAudit({
            id: this.ids.next("audit"),
            actorUserId: input.actorUserId,
            deviceId: request.deviceId,
            requestId: request.id,
            action: "pairing_request_expire",
            summary: { gatewayId: intent.gatewayId, reason: "intent_expired" },
            result: "expired",
            at: now,
            operationId: input.operationId ?? null,
          });
          return failure<ApprovedMobileDeviceView>(
            "pairing_request_expired",
            "pairing request has expired",
            409,
          );
        }
        if (request.status !== "pending_owner_confirmation") {
          return failure<ApprovedMobileDeviceView>(
            "pairing_request_not_pending",
            "pairing request is no longer pending",
            409,
          );
        }
        if (intent.status !== "redeemed") {
          return failure<ApprovedMobileDeviceView>(
            "pairing_request_not_pending",
            "pairing intent is no longer pending",
            409,
          );
        }
        if (!isMobileGrantSubset(approvedGrants, request.requestedGrants)) {
          return failure<ApprovedMobileDeviceView>(
            "pairing_scope_not_subset",
            "approved grants must be a subset of requested grants",
            400,
          );
        }
        for (const grant of approvedGrants) {
          if (!this.resourceIsOwned(input.actorUserId, intent.gatewayId, grant.resource)) {
            return failure<ApprovedMobileDeviceView>(
              "resource_not_authorized",
              "approved grant resource is not owned by the owner",
              403,
            );
          }
        }
        const bundle = parseDevicePublicBundle(request.devicePublicBundle);
        if (
          !bundle ||
          bundle.deviceId !== request.deviceId ||
          deviceKeyFingerprint(bundle) !== request.deviceKeyFingerprint
        ) {
          return failure<ApprovedMobileDeviceView>(
            "invalid_device_bundle",
            "stored device public bundle no longer matches its fingerprint",
            409,
          );
        }
        if (!this.repository.decidePairingRequest(
          request.id,
          input.actorUserId,
          "pending_owner_confirmation",
          "approved",
          now,
        )) {
          return failure<ApprovedMobileDeviceView>(
            "pairing_request_not_pending",
            "pairing request was decided concurrently",
            409,
          );
        }
        const device: MobileDeviceRecord = {
          id: request.deviceId,
          userId: input.actorUserId,
          publicBundle: bundle,
          keyFingerprint: request.deviceKeyFingerprint,
          displayLabel: request.displayLabel,
          status: "active",
          createdAt: now,
          revokedAt: null,
        };
        this.repository.insertDevice(device);
        const grants: StoredMobileGrant[] = approvedGrants.map((grant) => ({
          ...grant,
          id: this.ids.next("grant"),
          deviceId: device.id,
          userId: input.actorUserId,
          grantRevision: 1,
          createdAt: now,
          revokedAt: null,
        }));
        this.repository.insertGrants(grants);
        if (!this.repository.markPairingIntentBurned(intent.id, now)) {
          throw new MobileIdentityRepositoryConflict("pairing_intent_active");
        }
        this.repository.appendAudit({
          id: this.ids.next("audit"),
          actorUserId: input.actorUserId,
          deviceId: device.id,
          requestId: request.id,
          action: "device_approve",
          summary: {
            gatewayId: intent.gatewayId,
            keyFingerprintPrefix: device.keyFingerprint.slice(0, 8),
            ...grantSummary(approvedGrants),
          },
          result: "approved",
          at: now,
          operationId: input.operationId ?? null,
        });
        return identityOk(deviceView(device, grants));
      });
    } catch (error) {
      const conflict = conflictResult<ApprovedMobileDeviceView>(error);
      if (conflict) return conflict;
      throw error;
    }
  }

  denyPairingRequest(input: {
    requestId: string;
    actorUserId: string;
    operationId?: string;
  }): MobileIdentityResult<{ requestId: string; status: "denied"; decidedAt: number }> {
    if (!this.featureEnabled()) {
      return failure("feature_disabled", "mobile identity is disabled", 404);
    }
    if (!validObjectId(input.actorUserId) || !validOperationId(input.operationId)) {
      return failure("invalid_pairing_request", "invalid owner or operation id", 400);
    }
    const now = this.clock.now();
    return this.repository.transaction(() => {
      const request = this.repository.findPairingRequestById(input.requestId);
      if (!request || request.userId !== input.actorUserId) {
        return failure<{ requestId: string; status: "denied"; decidedAt: number }>(
          "pairing_request_not_found",
          "pairing request was not found",
          404,
        );
      }
      const intent = this.repository.findIntentById(request.intentId);
      if (!intent || intent.userId !== input.actorUserId) {
        return failure<{ requestId: string; status: "denied"; decidedAt: number }>(
          "pairing_request_not_found",
          "pairing request was not found",
          404,
        );
      }
      if (now >= intent.expiresAt) {
        this.repository.decidePairingRequest(
          request.id,
          input.actorUserId,
          "pending_owner_confirmation",
          "expired",
          now,
        );
        this.repository.markPairingIntentExpired(intent.id, now);
        this.repository.appendAudit({
          id: this.ids.next("audit"),
          actorUserId: input.actorUserId,
          deviceId: request.deviceId,
          requestId: request.id,
          action: "pairing_request_expire",
          summary: { gatewayId: intent.gatewayId, reason: "intent_expired" },
          result: "expired",
          at: now,
          operationId: input.operationId ?? null,
        });
        return failure<{ requestId: string; status: "denied"; decidedAt: number }>(
          "pairing_request_expired",
          "pairing request has expired",
          409,
        );
      }
      if (
        !this.repository.decidePairingRequest(
          request.id,
          input.actorUserId,
          "pending_owner_confirmation",
          "denied",
          now,
        )
      ) {
        return failure<{ requestId: string; status: "denied"; decidedAt: number }>(
          "pairing_request_not_pending",
          "pairing request is no longer pending",
          409,
        );
      }
      this.repository.markPairingIntentBurned(intent.id, now);
      this.repository.appendAudit({
        id: this.ids.next("audit"),
        actorUserId: input.actorUserId,
        deviceId: request.deviceId,
        requestId: request.id,
        action: "pairing_request_deny",
        summary: {
          gatewayId: intent.gatewayId,
          reason: "owner_denied",
          keyFingerprintPrefix: request.deviceKeyFingerprint.slice(0, 8),
        },
        result: "denied",
        at: now,
        operationId: input.operationId ?? null,
      });
      return identityOk({ requestId: request.id, status: "denied", decidedAt: now });
    });
  }

  listDevices(userId: string): MobileIdentityResult<ApprovedMobileDeviceView[]> {
    if (!this.featureEnabled()) {
      return failure("feature_disabled", "mobile identity is disabled", 404);
    }
    if (!validObjectId(userId)) {
      return failure("invalid_pairing_request", "owner id is invalid", 400);
    }
    return identityOk(
      this.repository.listDevicesForUser(userId)
        .map((device) => deviceView(device, this.repository.listActiveGrants(device.id, userId))),
    );
  }

  revokeDevice(input: {
    deviceId: string;
    actorUserId: string;
    operationId?: string;
  }): MobileIdentityResult<ApprovedMobileDeviceView> {
    if (!this.featureEnabled()) {
      return failure("feature_disabled", "mobile identity is disabled", 404);
    }
    if (!validObjectId(input.actorUserId) || !validOperationId(input.operationId)) {
      return failure("invalid_pairing_request", "invalid owner or operation id", 400);
    }
    const now = this.clock.now();
    return this.repository.transaction(() => {
      const device = this.repository.findDeviceById(input.deviceId);
      if (!device || device.userId !== input.actorUserId) {
        return failure<ApprovedMobileDeviceView>(
          "device_not_found",
          "mobile device was not found",
          404,
        );
      }
      if (device.status === "revoked") {
        return identityOk(
          deviceView(device, this.repository.listActiveGrants(device.id, input.actorUserId)),
        );
      }
      if (!this.repository.markDeviceRevoked(device.id, input.actorUserId, now)) {
        return failure<ApprovedMobileDeviceView>(
          "persistence_conflict",
          "mobile device changed during revocation",
          409,
          true,
        );
      }
      this.repository.revokeAllGrants(device.id, input.actorUserId, now);
      const revoked: MobileDeviceRecord = { ...device, status: "revoked", revokedAt: now };
      this.repository.appendAudit({
        id: this.ids.next("audit"),
        actorUserId: input.actorUserId,
        deviceId: device.id,
        requestId: null,
        action: "device_revoke",
        summary: { keyFingerprintPrefix: device.keyFingerprint.slice(0, 8) },
        result: "revoked",
        at: now,
        operationId: input.operationId ?? null,
      });
      return identityOk(deviceView(revoked, []));
    });
  }

  authorizeGrant(
    input: AuthorizeMobileGrantInput,
  ): MobileIdentityResult<AuthorizedMobileGrantView> {
    if (!this.featureEnabled()) {
      return failure("feature_disabled", "mobile identity is disabled", 404);
    }
    const resource = normalizeMobileResource(input.resource);
    if (!validObjectId(input.userId) || !isMobileCapability(input.capability) || !resource) {
      return failure("authorization_denied", "mobile authorization was denied", 403);
    }
    const device = this.repository.findDeviceById(input.deviceId);
    if (!device || device.userId !== input.userId || device.status !== "active") {
      return failure("authorization_denied", "mobile authorization was denied", 403);
    }
    const now = this.clock.now();
    const grant = this.repository.listActiveGrants(device.id, input.userId).find((candidate) =>
      grantAllowsAt(candidate, input.capability as MobileCapability, resource, now));
    if (!grant) {
      return failure("authorization_denied", "mobile authorization was denied", 403);
    }
    return identityOk({
      deviceId: device.id,
      grantId: grant.id,
      capability: input.capability as MobileCapability,
      resource,
      constraints: grant.constraints,
      grantRevision: grant.grantRevision,
    });
  }

  listAudit(userId: string, limit = 100): MobileIdentityResult<ReturnType<MobileIdentityRepository["listAudit"]>> {
    if (!this.featureEnabled()) {
      return failure("feature_disabled", "mobile identity is disabled", 404);
    }
    if (!validObjectId(userId)) {
      return failure("invalid_pairing_request", "owner id is invalid", 400);
    }
    return identityOk(this.repository.listAudit(userId, limit));
  }

  private resourceIsOwned(
    userId: string,
    gatewayId: string,
    resource: MobileResourceRef,
  ): boolean {
    if (resource.kind === "gateway") return resource.id === gatewayId;
    return this.resourceAuthorizer?.isOwnedByUser(userId, resource) ?? false;
  }
}
