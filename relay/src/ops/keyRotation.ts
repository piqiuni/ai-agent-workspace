import { timingSafeEqual } from "node:crypto";
import { pushCredentialAad } from "../control/pushStore.js";
import { validatePublicRelayState } from "../control/snapshot.js";
import { SecretBox, SecretBoxError } from "../control/secretBox.js";
import type {
  PublicRelayStateSnapshot,
  StoredPushCredential,
} from "../control/types.js";
import { hashPushToken } from "../control/validation.js";

export type PublicKeyRotationErrorCode =
  | "invalid_key"
  | "key_unchanged"
  | "state_invalid"
  | "token_decrypt_failed";

export class PublicKeyRotationError extends Error {
  constructor(
    readonly code: PublicKeyRotationErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "PublicKeyRotationError";
  }
}

function boxFor(key: Uint8Array): SecretBox {
  try {
    return new SecretBox(key);
  } catch {
    throw new PublicKeyRotationError("invalid_key", "push encryption keys must be exactly 32 bytes");
  }
}

function sameKey(left: Uint8Array, right: Uint8Array): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.byteLength === b.byteLength && timingSafeEqual(a, b);
}

export function rotatePublicPushEncryptionKey(
  snapshot: PublicRelayStateSnapshot,
  options: { readonly oldKey: Uint8Array; readonly newKey: Uint8Array },
): PublicRelayStateSnapshot {
  let validated: PublicRelayStateSnapshot;
  try {
    validated = validatePublicRelayState(snapshot);
  } catch {
    throw new PublicKeyRotationError("state_invalid", "state snapshot is invalid");
  }
  const oldBox = boxFor(options.oldKey);
  const newBox = boxFor(options.newKey);
  if (sameKey(options.oldKey, options.newKey)) {
    throw new PublicKeyRotationError("key_unchanged", "new push encryption key must differ");
  }
  const pushCredentials: StoredPushCredential[] = [];
  for (const push of validated.pushCredentials) {
    const aad = pushCredentialAad(
      push.accountId,
      push.deviceId,
      push.platform,
      push.credentialId,
    );
    let token: string;
    try {
      token = oldBox.decrypt(push.tokenCiphertext, aad);
    } catch (error) {
      if (error instanceof SecretBoxError) {
        throw new PublicKeyRotationError(
          "token_decrypt_failed",
          "a stored push credential could not be opened with the old key",
        );
      }
      throw error;
    }
    if (hashPushToken(token) !== push.tokenFingerprint) {
      throw new PublicKeyRotationError(
        "token_decrypt_failed",
        "a stored push credential failed fingerprint verification",
      );
    }
    const tokenCiphertext = newBox.encrypt(token, aad);
    const reopened = newBox.decrypt(tokenCiphertext, aad);
    if (hashPushToken(reopened) !== push.tokenFingerprint) {
      throw new PublicKeyRotationError(
        "token_decrypt_failed",
        "a rotated push credential failed verification",
      );
    }
    pushCredentials.push(Object.freeze({ ...push, tokenCiphertext }));
  }
  try {
    return validatePublicRelayState(
      Object.freeze({
        ...validated,
        pushCredentials: Object.freeze(pushCredentials),
      }),
    );
  } catch {
    throw new PublicKeyRotationError("state_invalid", "rotated state snapshot is invalid");
  }
}
