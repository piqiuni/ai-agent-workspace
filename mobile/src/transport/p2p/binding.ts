import {
  buildSessionScope,
  bytesToHex,
  deepFreeze,
  encodeAnswerDigestInput,
  encodeCandidateTicketDigestInput,
  encodeFinalBindingDigestInput,
  encodeOfferDigestInput,
  encodeSessionScopeDigestInput,
  encodeSignalingBindingDigestInput,
  encodeTransportProfileDigestInput,
  type AnswerDescription,
  type CandidateTicket,
  type OfferDescription,
  type P2pBindingMaterial,
  type SignalingPhaseBindingMaterial,
  type TransportProfile,
} from '@sovrel/p2p-transport';
import { P2pTransportError } from './errors';
import type { P2pAsyncSha256 } from './types';

async function digestHex(
  preimage: Uint8Array,
  sha256: P2pAsyncSha256,
): Promise<string> {
  let digest: unknown;
  try {
    digest = await sha256(preimage);
  } catch {
    throw new P2pTransportError('crypto_unavailable');
  }
  if (!(digest instanceof Uint8Array) || digest.length !== 32) {
    throw new P2pTransportError('crypto_unavailable');
  }
  return bytesToHex(digest);
}

export async function createSignalingPhaseBinding(
  ticket: CandidateTicket,
  offer: OfferDescription,
  sha256: P2pAsyncSha256,
): Promise<SignalingPhaseBindingMaterial> {
  const candidateTicketDigest = await digestHex(
    encodeCandidateTicketDigestInput(ticket),
    sha256,
  );
  const sessionScope = buildSessionScope(ticket, candidateTicketDigest);
  const sessionScopeDigest = await digestHex(
    encodeSessionScopeDigestInput(sessionScope),
    sha256,
  );
  const offerDigest = await digestHex(encodeOfferDigestInput(offer), sha256);
  const signalingBindingDigest = await digestHex(
    encodeSignalingBindingDigestInput(sessionScopeDigest, offerDigest),
    sha256,
  );
  return deepFreeze({
    stage: 'pre-answer' as const,
    candidateTicketDigest,
    sessionScope,
    sessionScopeDigest,
    offerDigest,
    signalingBindingDigest,
  });
}

export async function createFinalBinding(
  phase: SignalingPhaseBindingMaterial,
  answer: AnswerDescription,
  profile: TransportProfile,
  sha256: P2pAsyncSha256,
): Promise<P2pBindingMaterial> {
  const answerDigest = await digestHex(encodeAnswerDigestInput(answer), sha256);
  const transportProfileDigest = await digestHex(
    encodeTransportProfileDigestInput(profile),
    sha256,
  );
  const p2pBindingDigest = await digestHex(
    encodeFinalBindingDigestInput(
      phase.sessionScopeDigest,
      phase.offerDigest,
      answerDigest,
      transportProfileDigest,
    ),
    sha256,
  );
  return deepFreeze({
    stage: 'final' as const,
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

/**
 * Uses the platform SHA-256 implementation only through explicit preimages;
 * no cryptographic logic is duplicated in the mobile adapter.
 */
export function loadExpoSha256(): P2pAsyncSha256 | null {
  try {
    const crypto = require('expo-crypto') as {
      readonly CryptoDigestAlgorithm?: { readonly SHA256?: string };
      readonly digest?: (algorithm: string, data: Uint8Array) => Promise<ArrayBuffer>;
    };
    const algorithm = crypto.CryptoDigestAlgorithm?.SHA256;
    if (typeof crypto.digest !== 'function' || typeof algorithm !== 'string') return null;
    return async (preimage) =>
      new Uint8Array(await crypto.digest!(algorithm, Uint8Array.from(preimage)));
  } catch {
    return null;
  }
}
