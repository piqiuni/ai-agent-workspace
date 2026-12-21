import type { DevicePublicBundle } from '../security/contracts';
import type { E2eeChannelBinding } from './e2eeContracts';

const MAGIC = [0x53, 0x47, 0x50, 0x31] as const;
const MAX_PREAMBLE_BYTES = 4_096;

function hex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function encodeMobileNoisePreamble(
  binding: E2eeChannelBinding,
  devicePublicBundle: DevicePublicBundle,
): Uint8Array {
  if (
    binding.capabilitySetDigest.byteLength !== 32 ||
    binding.bootstrapDigest.byteLength !== 32 ||
    binding.connectionNonce.byteLength !== 32 ||
    devicePublicBundle.deviceId !== binding.deviceId ||
    devicePublicBundle.keyEpoch !== binding.deviceKeyEpoch
  ) {
    throw new Error('invalid_noise_preamble');
  }
  const encoded = new TextEncoder().encode(
    JSON.stringify({
      v: 1,
      gatewayId: binding.gatewayId,
      deviceId: binding.deviceId,
      gatewayKeyEpoch: binding.gatewayKeyEpoch,
      deviceKeyEpoch: binding.deviceKeyEpoch,
      capabilitySetDigest: hex(binding.capabilitySetDigest),
      route: binding.route,
      bootstrapDigest: hex(binding.bootstrapDigest),
      connectionNonce: hex(binding.connectionNonce),
      devicePublicBundle: {
        version: devicePublicBundle.version,
        deviceId: devicePublicBundle.deviceId,
        ed25519PublicKey: devicePublicBundle.ed25519PublicKey,
        x25519PublicKey: devicePublicBundle.x25519PublicKey,
        signingAlgorithm: devicePublicBundle.signingAlgorithm,
        encryptionAlgorithm: devicePublicBundle.encryptionAlgorithm,
        keyEpoch: devicePublicBundle.keyEpoch,
        createdAt: devicePublicBundle.createdAt,
      },
    }),
  );
  if (encoded.byteLength === 0 || encoded.byteLength > MAX_PREAMBLE_BYTES - 8) {
    throw new Error('invalid_noise_preamble');
  }
  const output = new Uint8Array(8 + encoded.byteLength);
  output.set(MAGIC, 0);
  output[4] = (encoded.byteLength >>> 24) & 0xff;
  output[5] = (encoded.byteLength >>> 16) & 0xff;
  output[6] = (encoded.byteLength >>> 8) & 0xff;
  output[7] = encoded.byteLength & 0xff;
  output.set(encoded, 8);
  return output;
}
