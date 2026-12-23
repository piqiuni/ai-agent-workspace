import { bytesEqual } from "@sovrel/p2p-transport";

import { GatewayP2pError } from "./errors.js";
import type {
  GatewayP2pAuthoritySnapshot,
  GatewayP2pLeaseState,
  GatewayP2pSignalProjection,
  GatewayP2pWriteSnapshot,
} from "./types.js";

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

const MAX_LEASE_MS = 60_000;
const MAX_ABSOLUTE_LEASE_MS = 8 * 60 * 60 * 1_000;

export function validateGatewayP2pLease(
  lease: GatewayP2pLeaseState,
  now: number,
): void {
  if (
    typeof lease !== "object" ||
    lease === null ||
    !isNonNegativeSafeInteger(lease.sessionStartedAt) ||
    !isNonNegativeSafeInteger(lease.issuedAt) ||
    !isNonNegativeSafeInteger(lease.expiresAt) ||
    !isNonNegativeSafeInteger(lease.absoluteExpiresAt) ||
    lease.sessionStartedAt > now ||
    lease.issuedAt > now ||
    lease.issuedAt < lease.sessionStartedAt ||
    lease.expiresAt <= lease.issuedAt ||
    lease.expiresAt <= now ||
    lease.expiresAt > lease.absoluteExpiresAt ||
    lease.expiresAt - lease.issuedAt > MAX_LEASE_MS ||
    lease.absoluteExpiresAt <= now ||
    lease.absoluteExpiresAt - lease.sessionStartedAt > MAX_ABSOLUTE_LEASE_MS ||
    lease.absoluteExpiresAt - lease.sessionStartedAt <= 0
  ) {
    throw new GatewayP2pError(
      "p2p_authorization_changed",
      "P2P lease is missing or outside the 60-second / 8-hour bounds",
    );
  }
}

export function assertGatewayP2pAuthorityMatches(
  snapshot: GatewayP2pAuthoritySnapshot,
  ticket: import("@sovrel/p2p-transport").CandidateTicket,
  projection: GatewayP2pSignalProjection,
  now: number,
): void {
  const authGrantRevision = Number(snapshot.auth.grantRevision);
  if (
    snapshot.auth.userId.trim().length === 0 ||
    snapshot.auth.deviceId !== ticket.deviceId ||
    !Number.isSafeInteger(authGrantRevision) ||
    authGrantRevision !== ticket.grantRevision ||
    snapshot.gatewayId !== ticket.gatewayId ||
    snapshot.deviceId !== ticket.deviceId ||
    snapshot.gatewayKeyEpoch !== ticket.gatewayKeyEpoch ||
    snapshot.deviceKeyEpoch !== ticket.deviceKeyEpoch ||
    snapshot.grantRevision !== ticket.grantRevision ||
    snapshot.routeGeneration !== ticket.routeGeneration ||
    snapshot.p2pPolicyRevision !== ticket.p2pPolicyRevision ||
    snapshot.killGeneration !== ticket.killGeneration ||
    snapshot.capabilitySetDigest !== ticket.capabilitySetDigest ||
    snapshot.bootstrapDigest !== ticket.bootstrapDigest ||
    snapshot.relayRouteId !== projection.routeId ||
    snapshot.relaySessionId !== projection.connectionId ||
    snapshot.relayHealthy !== true ||
    snapshot.expectedDeviceX25519PublicKey.byteLength !== 32 ||
    snapshot.auth.grants.length === 0 ||
    !isNonNegativeSafeInteger(snapshot.routeGeneration) ||
    snapshot.routeGeneration < 1
  ) {
    throw new GatewayP2pError(
      "p2p_authorization_changed",
      "P2P authority does not match the signed ticket",
    );
  }
  validateGatewayP2pLease(snapshot.lease, now);
}

export function assertGatewayP2pAuthorityContinuity(
  snapshot: GatewayP2pAuthoritySnapshot,
  previous: GatewayP2pAuthoritySnapshot,
  now: number,
): void {
  if (
    snapshot.relayRouteId !== previous.relayRouteId ||
    snapshot.relaySessionId !== previous.relaySessionId ||
    !bytesEqual(
      snapshot.expectedDeviceX25519PublicKey,
      previous.expectedDeviceX25519PublicKey,
    ) ||
    snapshot.lease.sessionStartedAt !== previous.lease.sessionStartedAt ||
    snapshot.lease.absoluteExpiresAt !== previous.lease.absoluteExpiresAt ||
    snapshot.lease.issuedAt < previous.lease.issuedAt ||
    snapshot.lease.expiresAt < previous.lease.expiresAt
  ) {
    throw new GatewayP2pError(
      "p2p_authorization_changed",
      "P2P route or device authority changed during the attempt",
    );
  }
  validateGatewayP2pLease(snapshot.lease, now);
}

export function validateWriteSnapshot(input: unknown): GatewayP2pWriteSnapshot {
  if (
    typeof input !== "object" ||
    input === null ||
    !isNonNegativeSafeInteger((input as GatewayP2pWriteSnapshot).inFlightWrites) ||
    !isNonNegativeSafeInteger((input as GatewayP2pWriteSnapshot).outcomeUnknownWrites)
  ) {
    throw new GatewayP2pError("p2p_write_hazard", "P2P write safety snapshot is invalid");
  }
  return Object.freeze({
    inFlightWrites: (input as GatewayP2pWriteSnapshot).inFlightWrites,
    outcomeUnknownWrites: (input as GatewayP2pWriteSnapshot).outcomeUnknownWrites,
  });
}

export function assertNoGatewayP2pWriteHazard(snapshot: GatewayP2pWriteSnapshot): void {
  if (snapshot.inFlightWrites !== 0 || snapshot.outcomeUnknownWrites !== 0) {
    throw new GatewayP2pError(
      "p2p_write_hazard",
      "P2P switch is blocked while writes are in flight or outcome unknown",
    );
  }
}

