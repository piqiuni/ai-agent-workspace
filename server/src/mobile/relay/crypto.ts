import crypto from "node:crypto";

const STORE_KEY_SALT = Buffer.from("sovrel-mobile-relay-store-v1\0", "utf8");
const IV_BYTES = 12;
const TAG_BYTES = 16;
const ENVELOPE_PREFIX = "v1";

function storeKey(masterSecret: Buffer): Buffer {
  if (!Buffer.isBuffer(masterSecret) || masterSecret.byteLength === 0) {
    throw new TypeError("mobile relay master secret is required");
  }
  return Buffer.from(
    crypto.hkdfSync(
      "sha256",
      masterSecret,
      STORE_KEY_SALT,
      Buffer.from("secret-envelope\0", "utf8"),
      32,
    ),
  );
}

export function encryptRelaySecret(
  secret: Uint8Array,
  masterSecret: Buffer,
  aad: string,
): string {
  const key = storeKey(masterSecret);
  const iv = crypto.randomBytes(IV_BYTES);
  try {
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv, {
      authTagLength: TAG_BYTES,
    });
    cipher.setAAD(Buffer.from(aad, "utf8"));
    const ciphertext = Buffer.concat([cipher.update(secret), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [
      ENVELOPE_PREFIX,
      iv.toString("base64url"),
      ciphertext.toString("base64url"),
      tag.toString("base64url"),
    ].join(".");
  } finally {
    key.fill(0);
  }
}

export function decryptRelaySecret(
  envelope: string,
  masterSecret: Buffer,
  aad: string,
): Buffer {
  const parts = envelope.split(".");
  if (parts.length !== 4 || parts[0] !== ENVELOPE_PREFIX) {
    throw new Error("invalid mobile relay secret envelope");
  }
  const iv = Buffer.from(parts[1]!, "base64url");
  const ciphertext = Buffer.from(parts[2]!, "base64url");
  const tag = Buffer.from(parts[3]!, "base64url");
  if (iv.byteLength !== IV_BYTES || tag.byteLength !== TAG_BYTES) {
    throw new Error("invalid mobile relay secret envelope");
  }
  const key = storeKey(masterSecret);
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv, {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } finally {
    key.fill(0);
  }
}
