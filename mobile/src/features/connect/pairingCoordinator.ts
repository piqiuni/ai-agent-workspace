import {
  NativeSecurityError,
  isCanonicalHexDigest,
  type GatewayIdentity,
  type MobileGrant,
  type MobilePairingBootstrap,
  type MobilePlatform,
  type MobileRouteDescriptor,
  type NativeSecurityAdapter,
  type SshRouteDescriptor,
} from '../../security/contracts';
import {
  isKnownCapability,
  isKnownResourceKind,
  minimalPairingGrants,
  parsePairingPayload,
  selectTransportRoute,
  type PairingBootstrapErrorCode,
} from './bootstrap';
import type { ConnectionMetadataStore } from './connectionStore';
import type { PairingEnrollmentTransport } from './pairingEnrollmentTransport';
import type {
  ApprovedGatewayRecord,
  PairingProbeOutcome,
  PairingSession,
} from './types';
import type {
  SshAuthorizedKeyUploader,
  SshAuthorizedKeyInstallRequest,
  SshRouteCredentialManager,
} from '../../transport/ssh/routeCredentials';
import type { SshAuthorizedKeyProofPayload } from '../../transport/ssh/nativeContracts';

export type PairingFlowErrorCode =
  | PairingBootstrapErrorCode
  | 'relay_route_unavailable'
  | 'ssh_key_provisioning_required'
  | 'ssh_key_provisioning_failed'
  | 'native_security_unavailable'
  | 'identity_unavailable'
  | 'enrollment_transport_unavailable'
  | 'enrollment_transport_failed'
  | 'gateway_fingerprint_mismatch'
  | 'pairing_request_rejected'
  | 'pairing_denied'
  | 'pairing_expired'
  | 'pairing_revoked'
  | 'pairing_invalid_response'
  | 'relay_credential_unavailable'
  | 'unknown';

export class PairingFlowError extends Error {
  readonly code: PairingFlowErrorCode;

  constructor(code: PairingFlowErrorCode) {
    super(code);
    this.name = 'PairingFlowError';
    this.code = code;
  }
}

const REQUEST_ID_PATTERN =
  /^mpr:v1:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function mapNativeSecurityError(error: unknown): PairingFlowError {
  if (!(error instanceof NativeSecurityError)) return new PairingFlowError('unknown');
  switch (error.code) {
    case 'native_security_unavailable':
    case 'biometric_required':
    case 'keystore_unavailable':
      return new PairingFlowError('native_security_unavailable');
    case 'identity_unavailable':
    case 'device_identity_mismatch':
    case 'invalid_opaque_handle':
      return new PairingFlowError('identity_unavailable');
    case 'ssh_key_provisioning_required':
      return new PairingFlowError('ssh_key_provisioning_required');
    case 'gateway_verification_failed':
      return new PairingFlowError('gateway_fingerprint_mismatch');
    case 'enrollment_rejected':
      return new PairingFlowError('pairing_request_rejected');
    case 'relay_credential_unavailable':
      return new PairingFlowError('relay_credential_unavailable');
  }
}

function validGrants(grants: readonly MobileGrant[]): boolean {
  return grants.length > 0 && grants.every((grant) =>
    isKnownCapability(grant.capability) &&
    isKnownResourceKind(grant.resource.kind) &&
    typeof grant.resource.id === 'string' &&
    grant.resource.id.length > 0 &&
    grant.resource.id.length <= 200,
  );
}

function grantResourceKey(grant: MobileGrant): string {
  return `${grant.capability}\u0000${grant.resource.kind}\u0000${grant.resource.id}`;
}

function routeKey(route: MobileRouteDescriptor): string {
  return route.kind === 'relay'
    ? `relay\u0000${route.origin}\u0000${route.routeId}`
    : `ssh\u0000${route.username}\u0000${route.host}\u0000${route.port}\u0000${route.hostKeyFingerprint}\u0000${route.mobileProtocolPort}`;
}

function constraintsWithinRequest(
  requested: MobileGrant['constraints'],
  approved: MobileGrant['constraints'],
): boolean {
  if (requested?.readOnly === true && approved?.readOnly !== true) return false;
  if (requested?.noShell === true && approved?.noShell !== true) return false;
  if (
    requested?.expiresAt !== undefined &&
    (approved?.expiresAt === undefined || approved.expiresAt > requested.expiresAt)
  ) {
    return false;
  }
  if (requested?.maxAttachmentBytes !== undefined) {
    if (
      approved?.maxAttachmentBytes === undefined ||
      approved.maxAttachmentBytes > requested.maxAttachmentBytes
    ) {
      return false;
    }
  }
  return true;
}

function approvedRoutes(
  bootstrap: MobilePairingBootstrap,
  approved?: readonly MobileRouteDescriptor[],
): readonly MobileRouteDescriptor[] | null {
  if (!approved) return bootstrap.routes;
  if (approved.length > bootstrap.routes.length) return null;
  const allowed = new Set(bootstrap.routes.map(routeKey));
  if (!approved.every((route) => allowed.has(routeKey(route)))) return null;
  return approved;
}

function approvedGrantsWithinRequest(
  requested: readonly MobileGrant[],
  approved: readonly MobileGrant[] | undefined,
): approved is readonly MobileGrant[] {
  if (!approved || !validGrants(approved)) return false;
  const allowed = new Map(requested.map((grant) => [grantResourceKey(grant), grant]));
  const seen = new Set<string>();
  return approved.every((grant) => {
    const key = grantResourceKey(grant);
    const requestedGrant = allowed.get(key);
    if (!requestedGrant || seen.has(key)) return false;
    seen.add(key);
    return constraintsWithinRequest(requestedGrant.constraints, grant.constraints);
  });
}

function recordIdFor(gateway: GatewayIdentity, deviceId: string): string {
  return `mgw:v1:${gateway.id}:${deviceId}`;
}

export class PairingCoordinator {
  readonly #security: NativeSecurityAdapter;
  readonly #store: ConnectionMetadataStore;
  readonly #now: () => number;
  readonly #platform: MobilePlatform;
  readonly #gatewayHttpPort: number | undefined;
  readonly #requestedGrants?: readonly MobileGrant[];
  readonly #enrollment?: PairingEnrollmentTransport;
  readonly #sshCredentials?: SshRouteCredentialManager;
  readonly #uploadSshAuthorizedKey?: SshAuthorizedKeyUploader;

  constructor(input: {
    readonly security: NativeSecurityAdapter;
    readonly store: ConnectionMetadataStore;
    readonly platform: MobilePlatform;
    readonly gatewayHttpPort: number | undefined;
    readonly now?: () => number;
    readonly requestedGrants?: readonly MobileGrant[];
    readonly enrollmentTransport?: PairingEnrollmentTransport;
    readonly sshCredentials?: SshRouteCredentialManager;
    readonly uploadSshAuthorizedKey?: SshAuthorizedKeyUploader;
  }) {
    this.#security = input.security;
    this.#store = input.store;
    this.#platform = input.platform;
    this.#now = input.now ?? Date.now;
    const gatewayHttpPort = input.gatewayHttpPort;
    if (
      gatewayHttpPort !== undefined &&
      (!Number.isSafeInteger(gatewayHttpPort) ||
        gatewayHttpPort < 1 ||
        gatewayHttpPort > 65_535)
    ) {
      throw new PairingFlowError('pairing_request_rejected');
    }
    this.#gatewayHttpPort = gatewayHttpPort;
    if (input.requestedGrants && !validGrants(input.requestedGrants)) {
      throw new PairingFlowError('pairing_request_rejected');
    }
    this.#requestedGrants = input.requestedGrants;
    this.#enrollment = input.enrollmentTransport;
    this.#sshCredentials = input.sshCredentials;
    this.#uploadSshAuthorizedKey = input.uploadSshAuthorizedKey;
  }

  async start(rawPayload: string): Promise<PairingSession> {
    const now = this.#now();
    const parsed = parsePairingPayload(rawPayload, now, {
      gatewayHttpPort: this.#gatewayHttpPort,
    });
    if (!parsed.ok) throw new PairingFlowError(parsed.error);
    const bootstrap = parsed.value;
    if (!selectTransportRoute(bootstrap.routes)) {
      throw new PairingFlowError('relay_route_unavailable');
    }
    const requestedGrants =
      this.#requestedGrants ?? minimalPairingGrants(bootstrap.gateway.id);
    if (!validGrants(requestedGrants)) {
      throw new PairingFlowError('pairing_request_rejected');
    }

    try {
      await this.#security.verifyGatewayIdentity({
        publicBundle: bootstrap.gateway.publicBundle,
        expectedFingerprint: bootstrap.gateway.keyFingerprint,
      });
      const identity = await this.#security.getOrCreateDeviceIdentity({
        platform: this.#platform,
        displayLabel: 'Sovrel Mobile',
      });
      if (!isCanonicalHexDigest(identity.keyFingerprint)) {
        throw new NativeSecurityError('identity_unavailable');
      }
      let receipt = await this.#security.beginPairingEnrollment({
        bootstrap,
        keyHandle: identity.keyHandle,
        requestedGrants,
      });
      if (
        receipt.status !== 'pending_owner_confirmation' ||
        !REQUEST_ID_PATTERN.test(receipt.requestId) ||
        receipt.keyFingerprint !== identity.keyFingerprint ||
        !['prepared_not_submitted', 'submitted'].includes(receipt.transportState) ||
        !/^[A-Za-z0-9_-]{43}$/.test(receipt.nonce) ||
        !/^[A-Za-z0-9_-]{86}$/.test(receipt.enrollmentSignature) ||
        !isCanonicalHexDigest(receipt.bootstrapDigest) ||
        !Number.isSafeInteger(receipt.submittedAt) ||
        receipt.submittedAt <= 0 ||
        !receipt.displayLabel.trim()
      ) {
        throw new PairingFlowError('pairing_invalid_response');
      }
      let preparedSshRoutes: SshAuthorizedKeyInstallRequest[] = [];
      let session: PairingSession = Object.freeze({
        bootstrap,
        identity,
        receipt,
        requestedGrants,
        preparedSshRoutes,
      });
      try {
        preparedSshRoutes = await this.#prepareSshRoutes(
          bootstrap,
          identity,
          receipt,
          requestedGrants,
        );
        session = Object.freeze({ ...session, preparedSshRoutes });
      } catch (error) {
        await this.#cleanupPreparedSshRoutes(preparedSshRoutes);
        throw error;
      }
      if (receipt.transportState === 'prepared_not_submitted') {
        if (!this.#enrollment) {
          throw new PairingFlowError('enrollment_transport_unavailable');
        }
        try {
          await this.#enrollment.submit(session);
        } catch {
          await this.#cleanupPreparedSshRoutes(preparedSshRoutes);
          throw new PairingFlowError('enrollment_transport_failed');
        }
        try {
          await this.#security.markPairingSubmitted(receipt.requestId);
        } catch (error) {
          await this.#cleanupPreparedSshRoutes(preparedSshRoutes);
          throw mapNativeSecurityError(error);
        }
        receipt = Object.freeze({
          ...receipt,
          transportState: 'submitted',
        });
        session = Object.freeze({ ...session, receipt });
      }
      return session;
    } catch (error) {
      if (error instanceof PairingFlowError) throw error;
      throw mapNativeSecurityError(error);
    }
  }

  async #prepareSshRoutes(
    bootstrap: PairingSession['bootstrap'],
    identity: PairingSession['identity'],
    receipt: PairingSession['receipt'],
    requestedGrants: readonly MobileGrant[],
  ): Promise<SshAuthorizedKeyInstallRequest[]> {
    const sshRoutes = bootstrap.routes.filter(
      (route): route is SshRouteDescriptor => route.kind === 'ssh',
    );
    if (sshRoutes.length === 0) return [];
    if (!this.#sshCredentials || !this.#uploadSshAuthorizedKey) {
      throw new PairingFlowError('ssh_key_provisioning_required');
    }
    const prepared: SshAuthorizedKeyInstallRequest[] = [];
    for (const route of sshRoutes) {
      let credential;
      try {
        credential = await this.#sshCredentials.prepare({
          gatewayId: bootstrap.gateway.id,
          deviceId: identity.deviceId,
          bootstrapDigest: receipt.bootstrapDigest,
          route,
        });
      } catch {
        throw new PairingFlowError('ssh_key_provisioning_failed');
      }
      const request: SshAuthorizedKeyInstallRequest = {
        gatewayId: bootstrap.gateway.id,
        deviceId: identity.deviceId,
        bootstrapDigest: receipt.bootstrapDigest,
        route,
        routeHandle: credential.view.routeHandle,
        keyHandle: credential.view.keyHandle,
        publicKey: credential.view.publicKey,
        keyFingerprint: credential.view.fingerprint,
        authorizedKeysLine: credential.authorizedKeysLine,
      };
      let authorizedRequest: SshAuthorizedKeyInstallRequest | null = null;
      try {
        const mutationSignature = await this.#signSshMutation({
          action: 'upsert',
          gatewayId: request.gatewayId,
          deviceId: request.deviceId,
          bootstrapDigest: request.bootstrapDigest,
          route,
          routeHandle: request.routeHandle,
          keyHandle: request.keyHandle,
          publicKey: request.publicKey,
          nonce: receipt.nonce,
          issuedAt: receipt.submittedAt,
        });
        authorizedRequest = {
          ...request,
          authorization: {
            kind: 'pairing-enrollment',
            bootstrap,
            devicePublicBundle: identity.publicBundle,
            requestedGrants,
            nonce: receipt.nonce,
            issuedAt: receipt.submittedAt,
            signature: receipt.enrollmentSignature,
            mutationSignature,
          },
        };
        await this.#uploadSshAuthorizedKey(authorizedRequest);
      } catch (error) {
        await this.#cleanupPreparedSshRoutes([
          ...prepared,
          ...(authorizedRequest ? [authorizedRequest] : [request]),
        ]);
        throw error instanceof PairingFlowError
          ? error
          : new PairingFlowError('ssh_key_provisioning_failed');
      }
      if (!authorizedRequest) throw new PairingFlowError('ssh_key_provisioning_failed');
      prepared.push(authorizedRequest);
    }
    return prepared;
  }

  async #cleanupPreparedSshRoutes(
    requests: readonly SshAuthorizedKeyInstallRequest[],
  ): Promise<void> {
    for (const request of requests) {
      const authorization = await this.#pairingRemovalAuthorization(request);
      if (authorization) {
        try {
          await this.#uploadSshAuthorizedKey?.remove?.({
            gatewayId: request.gatewayId,
            deviceId: request.deviceId,
            bootstrapDigest: request.bootstrapDigest,
            route: request.route,
            routeHandle: request.routeHandle,
            keyHandle: request.keyHandle,
            publicKey: request.publicKey,
            keyFingerprint: request.keyFingerprint,
            authorization,
          });
        } catch {
          // Pairing cleanup is best effort; the Gateway ledger keeps removal pending.
        }
      }
      await this.#sshCredentials?.revoke({
        routeHandle: request.routeHandle,
        keyHandle: request.keyHandle,
      }).catch(() => {});
    }
  }

  async cancel(session: PairingSession): Promise<void> {
    await this.#cleanupPreparedSshRoutes(session.preparedSshRoutes ?? []);
  }

  async #pairingRemovalAuthorization(
    request: SshAuthorizedKeyInstallRequest,
  ): Promise<SshAuthorizedKeyInstallRequest['authorization'] | null> {
    const authorization = request.authorization;
    if (!authorization || authorization.kind !== 'pairing-enrollment') return authorization ?? null;
    try {
      const mutationSignature = await this.#signSshMutation({
        action: 'remove',
        gatewayId: request.gatewayId,
        deviceId: request.deviceId,
        bootstrapDigest: request.bootstrapDigest,
        route: request.route,
        routeHandle: request.routeHandle,
        keyHandle: request.keyHandle,
        publicKey: request.publicKey,
        nonce: authorization.nonce,
        issuedAt: authorization.issuedAt,
      });
      return { ...authorization, mutationSignature };
    } catch {
      return null;
    }
  }

  async #signSshMutation(input: {
    readonly action: 'upsert' | 'remove';
    readonly gatewayId: string;
    readonly deviceId: string;
    readonly bootstrapDigest: string;
    readonly route: SshRouteDescriptor;
    readonly routeHandle: string;
    readonly keyHandle: string;
    readonly publicKey: string;
    readonly nonce: string;
    readonly issuedAt: number;
  }): Promise<string> {
    const signer = this.#sshCredentials?.signAuthorizedKeyMutation;
    if (!signer) throw new PairingFlowError('ssh_key_provisioning_required');
    const payload: SshAuthorizedKeyProofPayload = {
      v: 1,
      type: 'mobile-ssh-authorized-key',
      ...input,
    };
    let signature: string;
    try {
      signature = await signer(payload);
    } catch {
      throw new PairingFlowError('ssh_key_provisioning_failed');
    }
    if (!/^[A-Za-z0-9_-]{86}$/.test(signature)) {
      throw new PairingFlowError('ssh_key_provisioning_failed');
    }
    return signature;
  }

  async probe(session: PairingSession): Promise<PairingProbeOutcome> {
    const now = this.#now();
    if (session.bootstrap.expiresAt <= now) {
      await this.#cleanupPreparedSshRoutes(session.preparedSshRoutes ?? []);
      throw new PairingFlowError('pairing_expired');
    }
    let result;
    try {
      if (this.#enrollment) {
        let signed;
        try {
          signed = await this.#enrollment.fetchDecision(session);
        } catch {
          throw new PairingFlowError('enrollment_transport_failed');
        }
        if (signed) {
          try {
            await this.#security.applyPairingDecision({
              requestId: session.receipt.requestId,
              decision: signed.decision,
              signature: signed.signature,
            });
          } catch (error) {
            throw mapNativeSecurityError(error);
          }
        }
      }
      result = await this.#security.probePairing({
        bootstrap: session.bootstrap,
        keyHandle: session.identity.keyHandle,
        requestId: session.receipt.requestId,
      });
    } catch (error) {
      if (error instanceof PairingFlowError) throw error;
      throw mapNativeSecurityError(error);
    }
    if (result.requestId !== session.receipt.requestId) {
      throw new PairingFlowError('pairing_invalid_response');
    }
    if (result.status === 'pending_owner_confirmation') {
      return Object.freeze({ status: 'pending', session });
    }
    if (result.status === 'denied') {
      await this.#cleanupPreparedSshRoutes(session.preparedSshRoutes ?? []);
      throw new PairingFlowError('pairing_denied');
    }
    if (result.status === 'expired' || result.status === 'burned') {
      await this.#cleanupPreparedSshRoutes(session.preparedSshRoutes ?? []);
      throw new PairingFlowError('pairing_expired');
    }
    if (result.status === 'revoked') {
      await this.#cleanupPreparedSshRoutes(session.preparedSshRoutes ?? []);
      try {
        await this.#security.revokeDevice({ deviceId: session.identity.deviceId });
      } catch (error) {
        throw mapNativeSecurityError(error);
      }
      throw new PairingFlowError('pairing_revoked');
    }
    const approved = result.approvedGrants;
    const grantRevision = result.grantRevision;
    const capabilitySetDigest = result.capabilitySetDigest;
    if (
      !approvedGrantsWithinRequest(session.requestedGrants, approved) ||
      !Number.isSafeInteger(grantRevision) ||
      (grantRevision ?? 0) <= 0 ||
      !isCanonicalHexDigest(capabilitySetDigest)
    ) {
      throw new PairingFlowError('pairing_invalid_response');
    }
    if (
      result.decidedAt !== undefined &&
      (!Number.isSafeInteger(result.decidedAt) || result.decidedAt <= 0)
    ) {
      throw new PairingFlowError('pairing_invalid_response');
    }
    const routes = approvedRoutes(session.bootstrap, result.approvedRoutes);
    if (!routes || !selectTransportRoute(routes)) {
      throw new PairingFlowError('relay_route_unavailable');
    }
    const record: ApprovedGatewayRecord = Object.freeze({
      schemaVersion: 'sovrel-mobile-gateway-v1',
      recordId: recordIdFor(session.bootstrap.gateway, session.identity.deviceId),
      gateway: session.bootstrap.gateway,
      deviceId: session.identity.deviceId,
      deviceKeyFingerprint: session.identity.keyFingerprint,
      deviceKeyEpoch: session.identity.publicBundle.keyEpoch,
      hardwareBacked: session.identity.hardwareBacked,
      biometricRequired: session.identity.biometricRequired,
      keyProtection: session.identity.keyProtection,
      routes: Object.freeze([...routes]),
      grants: Object.freeze([...approved]),
      grantRevision: grantRevision!,
      bootstrapDigest: session.receipt.bootstrapDigest,
      capabilitySetDigest: capabilitySetDigest!,
      approvedAt: result.decidedAt ?? now,
      lastConnectedAt: undefined,
    });
    await this.#store.save(record);
    return Object.freeze({ status: 'approved', record });
  }
}
