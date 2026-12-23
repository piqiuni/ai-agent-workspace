import {
  MAX_CANDIDATES_PER_END,
  MAX_FRAGMENTS,
  MAX_LOGICAL_MESSAGE_BYTES,
  MAX_SIGNALING_ENVELOPES,
  MAX_SIGNALING_TOTAL_CIPHERTEXT_BYTES,
  MOBILE_PROTOCOL_VERSION,
  P2P_BINDING_VERSION,
  P2P_SIGNALING_VERSION,
  P2P_TRANSPORT_VERSION,
  P2P_WIRE_VERSION,
  TICKET_TTL_MS,
  parseCandidateTicket,
  type CandidateTicket,
} from "@sovrel/p2p-transport";

import { randomNonceHex, ticketSigningBytes } from "./binding.js";
import { RELAY_P2P_SIGNALING_MAX_PLAINTEXT_BYTES } from "./relaySignalingFrame.js";
import type {
  GatewayP2pStunServer,
} from "./types.js";
import type { MobileGatewayIdentity } from "../gateway/identity.js";

const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const STUN_PROFILE_IDS = [
  "p2p.ice.primary",
  "p2p.ice.secondary",
  "p2p.ice.tertiary",
  "p2p.ice.quaternary",
] as const;

export interface GatewayP2pTicketIssuerOptions {
  readonly gateway: Pick<
    MobileGatewayIdentity,
    "gatewayId" | "keyEpoch"
  >;
  readonly sign: (preimage: Uint8Array) => Promise<Uint8Array> | Uint8Array;
  readonly now: () => number;
  readonly randomBytes: (size: number) => Uint8Array;
  readonly randomUUID?: () => string;
  readonly stunServers?: readonly GatewayP2pStunServer[];
}

export interface GatewayP2pTicketBinding {
  readonly deviceId: string;
  readonly deviceKeyEpoch: number;
  readonly grantRevision: number;
  readonly capabilitySetDigest: string;
  readonly p2pPolicyRevision: number;
  readonly killGeneration: number;
  readonly routeGeneration: number;
  readonly bootstrapDigest: string;
}

export async function issueGatewayP2pCandidateTicket(
  options: GatewayP2pTicketIssuerOptions,
  binding: GatewayP2pTicketBinding,
): Promise<CandidateTicket> {
  if (
    !binding.deviceId.startsWith("dev:v1:") ||
    !Number.isSafeInteger(binding.deviceKeyEpoch) ||
    binding.deviceKeyEpoch < 1 ||
    !Number.isSafeInteger(binding.grantRevision) ||
    binding.grantRevision < 1 ||
    !Number.isSafeInteger(binding.p2pPolicyRevision) ||
    binding.p2pPolicyRevision < 1 ||
    !Number.isSafeInteger(binding.killGeneration) ||
    binding.killGeneration < 0 ||
    !Number.isSafeInteger(binding.routeGeneration) ||
    binding.routeGeneration < 1 ||
    !/^[0-9a-f]{64}$/.test(binding.capabilitySetDigest) ||
    !/^[0-9a-f]{64}$/.test(binding.bootstrapDigest)
  ) {
    throw new Error("gateway_p2p_ticket_binding_invalid");
  }
  const issuedAt = options.now();
  if (!Number.isSafeInteger(issuedAt) || issuedAt < 0) {
    throw new Error("gateway_p2p_ticket_clock_invalid");
  }
  const p2pSessionId = (options.randomUUID ?? cryptoRandomUUID)();
  if (!UUID_V4.test(p2pSessionId)) {
    throw new Error("gateway_p2p_session_id_invalid");
  }
  const connectionNonce = randomNonceHex(options.randomBytes);
  const allowedIceProfiles = buildIceProfiles(options.stunServers);
  const gatherSrflx = allowedIceProfiles.some(
    (profile) => profile.stunMode === "self-hosted",
  );
  const unsigned = parseCandidateTicket({
    v: P2P_WIRE_VERSION,
    bindingVersion: P2P_BINDING_VERSION,
    protocolVersion: MOBILE_PROTOCOL_VERSION,
    transportVersion: P2P_TRANSPORT_VERSION,
    signalingVersion: P2P_SIGNALING_VERSION,
    gatewayId: options.gateway.gatewayId,
    deviceId: binding.deviceId,
    gatewayKeyEpoch: options.gateway.keyEpoch,
    deviceKeyEpoch: binding.deviceKeyEpoch,
    grantRevision: binding.grantRevision,
    capabilitySetDigest: binding.capabilitySetDigest,
    p2pPolicyRevision: binding.p2pPolicyRevision,
    killGeneration: binding.killGeneration,
    routeGeneration: binding.routeGeneration,
    p2pSessionId,
    bootstrapDigest: binding.bootstrapDigest,
    connectionNonce,
    offererRole: "mobile",
    answererRole: "gateway",
    allowedIceProfiles,
    candidatePolicy: {
      gatherHost: true,
      gatherSrflx,
      gatherRelay: false,
      trickle: true,
      maxCandidatesPerEnd: MAX_CANDIDATES_PER_END,
    },
    limits: {
      maxCandidatesPerEnd: MAX_CANDIDATES_PER_END,
      maxSignalingEnvelopes: MAX_SIGNALING_ENVELOPES,
      maxEnvelopeBytes: RELAY_P2P_SIGNALING_MAX_PLAINTEXT_BYTES,
      maxTotalCiphertextBytes: MAX_SIGNALING_TOTAL_CIPHERTEXT_BYTES,
      maxLogicalMessageBytes: MAX_LOGICAL_MESSAGE_BYTES,
      maxFragments: MAX_FRAGMENTS,
    },
    issuedAt,
    expiresAt: issuedAt + TICKET_TTL_MS,
    authContext: {
      authority: "gateway",
      algorithm: "ed25519",
      signerKeyEpoch: options.gateway.keyEpoch,
      signature: "00".repeat(64),
    },
  });
  const signature = await options.sign(ticketSigningBytes(unsigned));
  if (!(signature instanceof Uint8Array) || signature.byteLength !== 64) {
    throw new Error("gateway_p2p_ticket_signature_invalid");
  }
  return parseCandidateTicket({
    ...unsigned,
    authContext: {
      ...unsigned.authContext,
      signature: Buffer.from(signature).toString("hex"),
    },
  });
}

function buildIceProfiles(
  stunServers: readonly GatewayP2pStunServer[] | undefined,
): readonly Record<string, unknown>[] {
  if (!stunServers || stunServers.length === 0) {
    return [{
      id: STUN_PROFILE_IDS[0],
      transport: "udp",
      stunMode: "none",
      turnEnabled: false,
      publicStunEnabled: false,
    }];
  }
  if (stunServers.length > STUN_PROFILE_IDS.length) {
    throw new Error("gateway_p2p_ticket_stun_invalid");
  }
  return stunServers.map((server, index) => ({
    id: STUN_PROFILE_IDS[index],
    transport: "udp",
    stunMode: "self-hosted",
    stunServiceId: server.serviceId,
    turnEnabled: false,
    publicStunEnabled: false,
  }));
}

function cryptoRandomUUID(): string {
  return globalThis.crypto.randomUUID();
}
