import crypto from "node:crypto";
import type { CandidateTicket } from "@sovrel/p2p-transport";

import { mobileGrantSetDigest } from "../identity/capabilities.js";
import type { SqliteMobileIdentityRepository } from "../identity/sqliteRepository.js";
import type { MobileIdentityService } from "../identity/service.js";
import type { MobileRelayCredentialService } from "../relay/credentialService.js";
import type { MobileGatewayIdentity } from "../gateway/identity.js";
import { validateGatewayP2pLease } from "./authority.js";
import {
  decodeBase64Url32,
  verifyCandidateTicketSignature,
} from "./binding.js";
import type {
  GatewayP2pAuthorizationInput,
  GatewayP2pAuthoritySnapshot,
  GatewayP2pRoutePolicyProvider,
} from "./types.js";

const SAFE_ROUTE_SESSION_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export interface GatewayP2pRuntimeAuthorityOptions {
  readonly enabled: boolean | (() => boolean);
  readonly gateway: MobileGatewayIdentity;
  readonly identityRepository: SqliteMobileIdentityRepository;
  readonly identityService: MobileIdentityService;
  readonly relayCredentials: MobileRelayCredentialService;
  readonly policy: GatewayP2pRoutePolicyProvider;
  readonly now: () => number;
}

export interface GatewayP2pRuntimeAuthority {
  verifyTicket(ticket: CandidateTicket, canonicalBytes: Uint8Array): boolean;
  authorize(
    input: GatewayP2pAuthorizationInput,
  ): Promise<GatewayP2pAuthoritySnapshot | null>;
}

interface RuntimeAuthorityBase {
  readonly deviceId: string;
  readonly userId: string;
  readonly auth: import("../protocol/types.js").MobileAuthContext;
  readonly grantRevision: number;
  readonly capabilitySetDigest: string;
  readonly bootstrapDigest: string;
  readonly expectedDeviceX25519PublicKey: Uint8Array;
}

export function createGatewayP2pRuntimeAuthority(
  options: GatewayP2pRuntimeAuthorityOptions,
): GatewayP2pRuntimeAuthority {
  const isEnabled = () =>
    typeof options.enabled === "function" ? options.enabled() : options.enabled;
  const gatewayEd25519PublicKey = decodeBase64Url32(
    options.gateway.publicBundle.ed25519PublicKey,
  );

  function readBase(input: GatewayP2pAuthorizationInput): RuntimeAuthorityBase | null {
    const { ticket } = input;
    if (
      ticket.gatewayId !== options.gateway.gatewayId ||
      ticket.gatewayKeyEpoch !== options.gateway.keyEpoch ||
      ticket.authContext.signerKeyEpoch !== options.gateway.keyEpoch
    ) {
      return null;
    }
    const device = options.identityRepository.findDeviceById(ticket.deviceId);
    if (
      !device ||
      device.status !== "active" ||
      device.publicBundle.deviceId !== ticket.deviceId ||
      device.publicBundle.keyEpoch !== ticket.deviceKeyEpoch
    ) {
      return null;
    }
    const deviceAuth = options.identityService.authContextForDevice(device.userId, device.id);
    if (!deviceAuth) return null;
    const auth = Object.freeze({
      ...deviceAuth,
      gatewayId: options.gateway.gatewayId,
    });
    const grantRevision = Number(auth.grantRevision);
    if (!Number.isSafeInteger(grantRevision) || grantRevision !== ticket.grantRevision) {
      return null;
    }
    const grants = options.identityRepository.listActiveGrants(device.id, device.userId);
    const capabilitySetDigest = mobileGrantSetDigest(
      grants.map(({ capability, resource, constraints }) => ({
        capability,
        resource,
        constraints: constraints ?? {},
      })),
    );
    if (
      capabilitySetDigest !== ticket.capabilitySetDigest ||
      !/^[0-9a-f]{64}$/.test(capabilitySetDigest)
    ) {
      return null;
    }
    const routeContext = options.relayCredentials.routeBindingContext(
      input.routeId,
      device.id,
    );
    if (
      !routeContext ||
      routeContext.gatewayId !== options.gateway.gatewayId ||
      !routeContext.approved ||
      routeContext.approved.userId !== device.userId ||
      !constantTimeStringEqual(routeContext.approved.bootstrapDigest, ticket.bootstrapDigest)
    ) {
      return null;
    }
    const expectedDeviceX25519PublicKey = decodeBase64Url32(
      device.publicBundle.x25519PublicKey,
    );
    if (!expectedDeviceX25519PublicKey) return null;
    return {
      deviceId: device.id,
      userId: device.userId,
      auth,
      grantRevision,
      capabilitySetDigest,
      bootstrapDigest: ticket.bootstrapDigest,
      expectedDeviceX25519PublicKey,
    };
  }

  return Object.freeze({
    verifyTicket(ticket: CandidateTicket, canonicalBytes: Uint8Array): boolean {
      if (!isEnabled() || !gatewayEd25519PublicKey) return false;
      return verifyCandidateTicketSignature(
        ticket,
        canonicalBytes,
        gatewayEd25519PublicKey,
      );
    },
    async authorize(
      input: GatewayP2pAuthorizationInput,
    ): Promise<GatewayP2pAuthoritySnapshot | null> {
      if (!isEnabled()) return null;
      const before = readBase(input);
      if (!before) return null;
      let policy;
      try {
        policy = await options.policy.inspect({
          connectionId: input.connectionId,
          routeId: input.routeId,
          gatewayId: options.gateway.gatewayId,
          userId: before.userId,
          deviceId: before.deviceId,
          ticketIssuedAt: input.ticket.issuedAt,
        });
      } catch {
        return null;
      }
      const after = readBase(input);
      if (
        !after ||
        after.deviceId !== before.deviceId ||
        after.userId !== before.userId ||
        after.grantRevision !== before.grantRevision ||
        after.capabilitySetDigest !== before.capabilitySetDigest ||
        after.bootstrapDigest !== before.bootstrapDigest ||
        !Buffer.from(after.expectedDeviceX25519PublicKey).equals(
          Buffer.from(before.expectedDeviceX25519PublicKey),
        )
      ) {
        return null;
      }
      const now = options.now();
      if (
        !policy ||
        policy.relayRouteId !== input.routeId ||
        policy.relaySessionId !== input.connectionId ||
        policy.relayHealthy !== true ||
        !SAFE_ROUTE_SESSION_ID.test(policy.relaySessionId) ||
        policy.routeGeneration !== input.ticket.routeGeneration ||
        policy.p2pPolicyRevision !== input.ticket.p2pPolicyRevision ||
        policy.killGeneration !== input.ticket.killGeneration
      ) {
        return null;
      }
      try {
        validateGatewayP2pLease(policy.lease, now);
      } catch {
        return null;
      }
      return Object.freeze({
        auth: Object.freeze({ ...after.auth, grants: Object.freeze([...after.auth.grants]) }),
        gatewayId: options.gateway.gatewayId,
        deviceId: after.deviceId,
        gatewayKeyEpoch: options.gateway.keyEpoch,
        deviceKeyEpoch: input.ticket.deviceKeyEpoch,
        grantRevision: after.grantRevision,
        routeGeneration: policy.routeGeneration,
        p2pPolicyRevision: policy.p2pPolicyRevision,
        killGeneration: policy.killGeneration,
        capabilitySetDigest: after.capabilitySetDigest,
        bootstrapDigest: after.bootstrapDigest,
        relayRouteId: input.routeId,
        relaySessionId: policy.relaySessionId,
        relayHealthy: true,
        lease: Object.freeze({ ...policy.lease }),
        expectedDeviceX25519PublicKey: Uint8Array.from(
          after.expectedDeviceX25519PublicKey,
        ),
      });
    },
  });
}

function constantTimeStringEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  const leftDigest = Buffer.from(left, "utf8");
  const rightDigest = Buffer.from(right, "utf8");
  if (leftDigest.byteLength !== rightDigest.byteLength) return false;
  return crypto.timingSafeEqual(leftDigest, rightDigest);
}

