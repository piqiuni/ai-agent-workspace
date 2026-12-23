import crypto from "node:crypto";
import {
  buildSessionScope,
  bytesToHex,
  createSignalingPhaseBindingMaterial,
  deriveAnswerDigest,
  deriveCandidateTicketDigest,
  deriveFinalBindingDigest,
  deriveSessionScopeDigest,
  deriveTransportProfileDigest,
  encodeCandidateTicketDigestInput,
  type AnswerDescription,
  type CandidateTicket,
  type OfferDescription,
  type P2pBindingMaterial,
  type SessionScope,
  type Sha256Hex,
  type SignalingPhaseBindingMaterial,
  type TransportProfile,
} from "@sovrel/p2p-transport";

import { GatewayP2pError } from "./errors.js";
import type { GatewayP2pNoiseBinding } from "./types.js";

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const DIGEST_HEX = /^[0-9a-f]{64}$/;

export type GatewayP2pSha256 = (preimage: Uint8Array) => Uint8Array;

export const gatewayP2pSha256: GatewayP2pSha256 = (preimage) =>
  Uint8Array.from(crypto.createHash("sha256").update(preimage).digest());

export function sha256Hex(bytes: Uint8Array): Sha256Hex {
  return bytesToHex(gatewayP2pSha256(bytes));
}

export function assertDigestHex(value: unknown, label: string): Sha256Hex {
  if (typeof value !== "string" || !DIGEST_HEX.test(value)) {
    throw new GatewayP2pError("p2p_invalid_request", `${label} is not a SHA-256 digest`);
  }
  return value;
}

export function randomNonceHex(randomBytes: (size: number) => Uint8Array): Sha256Hex {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const bytes = randomBytes(32);
    if (!(bytes instanceof Uint8Array) || bytes.byteLength !== 32) {
      throw new GatewayP2pError("p2p_invalid_request", "random source returned invalid bytes");
    }
    if (bytes.some((byte) => byte !== 0)) return bytesToHex(bytes);
  }
  throw new GatewayP2pError("p2p_invalid_request", "random source returned a zero nonce");
}

export function decodeBase64Url32(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) return null;
  const bytes = Buffer.from(value, "base64url");
  return bytes.byteLength === 32 && bytes.toString("base64url") === value
    ? Uint8Array.from(bytes)
    : null;
}

export function deriveTicketScope(ticket: CandidateTicket): {
  readonly candidateTicketDigest: Sha256Hex;
  readonly sessionScope: SessionScope;
  readonly sessionScopeDigest: Sha256Hex;
} {
  const candidateTicketDigest = deriveCandidateTicketDigest(ticket, gatewayP2pSha256);
  const sessionScope = buildSessionScope(ticket, candidateTicketDigest);
  const sessionScopeDigest = deriveSessionScopeDigest(sessionScope, gatewayP2pSha256);
  return Object.freeze({ candidateTicketDigest, sessionScope, sessionScopeDigest });
}

export function verifyCandidateTicketSignature(
  ticket: CandidateTicket,
  canonicalBytes: Uint8Array,
  gatewayEd25519PublicKey: Uint8Array,
): boolean {
  if (
    gatewayEd25519PublicKey.byteLength !== 32 ||
    ticket.authContext.signerKeyEpoch !== ticket.gatewayKeyEpoch ||
    !/^[0-9a-f]{128}$/.test(ticket.authContext.signature)
  ) {
    return false;
  }
  try {
    const key = crypto.createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(gatewayEd25519PublicKey)]),
      format: "der",
      type: "spki",
    });
    return crypto.verify(
      null,
      Buffer.from(canonicalBytes),
      key,
      Buffer.from(ticket.authContext.signature, "hex"),
    );
  } catch {
    return false;
  }
}

export function ticketSigningBytes(ticket: CandidateTicket): Uint8Array {
  return encodeCandidateTicketDigestInput(ticket);
}

export function createPhaseBindingMaterial(
  ticket: CandidateTicket,
  offer: OfferDescription,
): SignalingPhaseBindingMaterial {
  return createSignalingPhaseBindingMaterial(ticket, offer, gatewayP2pSha256);
}

export function createFinalBindingMaterial(
  phase: SignalingPhaseBindingMaterial,
  answer: AnswerDescription,
  transportProfile: TransportProfile,
): P2pBindingMaterial {
  const answerDigest = deriveAnswerDigest(answer, gatewayP2pSha256);
  const transportProfileDigest = deriveTransportProfileDigest(
    transportProfile,
    gatewayP2pSha256,
  );
  const p2pBindingDigest = deriveFinalBindingDigest(
    phase.sessionScopeDigest,
    phase.offerDigest,
    answerDigest,
    transportProfileDigest,
    gatewayP2pSha256,
  );
  return Object.freeze({
    stage: "final" as const,
    candidateTicketDigest: phase.candidateTicketDigest,
    sessionScope: phase.sessionScope,
    sessionScopeDigest: phase.sessionScopeDigest,
    offerDigest: phase.offerDigest,
    signalingBindingDigest: phase.signalingBindingDigest,
    answerDigest,
    transportProfileDigest,
    p2pBindingDigest,
  });
}

export function createNoiseBinding(
  ticket: CandidateTicket,
  material: P2pBindingMaterial,
): GatewayP2pNoiseBinding {
  return Object.freeze({
    gatewayId: ticket.gatewayId,
    deviceId: ticket.deviceId,
    gatewayKeyEpoch: ticket.gatewayKeyEpoch,
    deviceKeyEpoch: ticket.deviceKeyEpoch,
    grantRevision: ticket.grantRevision,
    routeGeneration: ticket.routeGeneration,
    p2pPolicyRevision: ticket.p2pPolicyRevision,
    killGeneration: ticket.killGeneration,
    p2pSessionId: ticket.p2pSessionId,
    capabilitySetDigest: ticket.capabilitySetDigest,
    bootstrapDigest: ticket.bootstrapDigest,
    connectionNonce: ticket.connectionNonce,
    sessionScopeDigest: material.sessionScopeDigest,
    offerDigest: material.offerDigest,
    answerDigest: material.answerDigest,
    transportProfileDigest: material.transportProfileDigest,
    p2pBindingDigest: material.p2pBindingDigest,
  });
}

