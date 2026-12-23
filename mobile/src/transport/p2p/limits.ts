import {
  P2P_AEAD_TAG_BYTES,
  P2P_OUTER_LENGTH_BYTES,
  P2P_RECORD_HEADER_BYTES,
} from '@sovrel/p2p-transport';
import {
  MOBILE_E2EE_EFFECTIVE_MAX_APPLICATION_PAYLOAD,
  MOBILE_E2EE_MAX_NATIVE_FRAME_BYTES,
} from '../nativeE2eeFactory';

/**
 * The existing native E2EE bridge admits at most 65,535 outer bytes. Mobile
 * P2P therefore enforces the same exact boundary instead of truncating shared
 * 65,539-byte vectors; Gateway compatibility remains governed by the shared
 * profile negotiation.
 */
export const MOBILE_P2P_MAX_NOISE_OUTER_FRAME_BYTES = MOBILE_E2EE_MAX_NATIVE_FRAME_BYTES;
export const MOBILE_P2P_MAX_APPLICATION_PAYLOAD_BYTES =
  MOBILE_E2EE_EFFECTIVE_MAX_APPLICATION_PAYLOAD;
export const MOBILE_P2P_EFFECTIVE_LIMITS = Object.freeze({
  outerLengthBytes: P2P_OUTER_LENGTH_BYTES,
  recordHeaderBytes: P2P_RECORD_HEADER_BYTES,
  aeadTagBytes: P2P_AEAD_TAG_BYTES,
  maxNoiseOuterFrameBytes: MOBILE_P2P_MAX_NOISE_OUTER_FRAME_BYTES,
  maxApplicationPayloadBytes: MOBILE_P2P_MAX_APPLICATION_PAYLOAD_BYTES,
});
