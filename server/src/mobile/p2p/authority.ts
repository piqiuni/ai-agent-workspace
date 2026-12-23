import { bytesEqual } from "@sovrel/p2p-transport";

import { GatewayP2pError } from "./errors.js";
import type {
  GatewayP2pAuthoritySnapshot,
  GatewayP2pSignalProjection,
  GatewayP2pWriteSnapshot,
} from "./types.js";

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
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
  if (
    snapshot.leaseExpiresAt !== undefined &&
    (!isNonNegativeSafeInteger(snapshot.leaseExpiresAt) || snapshot.leaseExpiresAt <= now)
  ) {
    throw new GatewayP2pError("p2p_authorization_changed", "P2P session lease is not active");
  }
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
    (previous.leaseExpiresAt !== undefined &&
      snapshot.leaseExpiresAt !== undefined &&
      snapshot.leaseExpiresAt < previous.leaseExpiresAt)
  ) {
    throw new GatewayP2pError(
      "p2p_authorization_changed",
      "P2P route or device authority changed during the attempt",
    );
  }
  if (
    snapshot.leaseExpiresAt !== undefined &&
    (!isNonNegativeSafeInteger(snapshot.leaseExpiresAt) || snapshot.leaseExpiresAt <= now)
  ) {
    throw new GatewayP2pError("p2p_authorization_changed", "P2P session lease expired");
  }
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

