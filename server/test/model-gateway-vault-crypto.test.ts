import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import {
  buildModelCredentialAad,
  decryptModelCredential,
  deriveModelCredentialKey,
  encryptModelCredential,
  normalizeModelCredential,
  withDecryptedModelCredential,
  type ModelCredentialBinding,
} from "../src/modelGateway/credentialCrypto.js";
import { ModelGatewayError } from "../src/modelGateway/errors.js";

const MASTER = Buffer.alloc(32, 0x5a);
const SECRET = "sk-model-vault-secret-9876";
const BINDING: ModelCredentialBinding = {
  userId: "user-a",
  endpointId: "me:v1:00000000-0000-4000-8000-000000000001",
  credentialRevision: 1,
};

function expectCode(operation: () => unknown, code: string): void {
  assert.throws(
    operation,
    (error: unknown) => error instanceof ModelGatewayError && error.code === code,
  );
}

function mutateEnvelopePart(envelope: string, partIndex: 1 | 2 | 3): string {
  const parts = envelope.split(".");
  const bytes = Buffer.from(parts[partIndex]!, "base64url");
  bytes[partIndex === 1 ? Math.min(1, bytes.length - 1) : 0] ^= 0x01;
  parts[partIndex] = bytes.toString("base64url");
  return parts.join(".");
}

test("normalizes credentials and exposes only a short mask", () => {
  const long = normalizeModelCredential(`  ${SECRET}\n`);
  assert.equal(long.bytes.toString("utf8"), SECRET);
  assert.equal(long.hint, "••••9876");
  long.bytes.fill(0);

  const short = normalizeModelCredential("abc");
  assert.equal(short.hint, "••••");
  short.bytes.fill(0);

  expectCode(() => normalizeModelCredential("   "), "invalid_credential");
  expectCode(() => normalizeModelCredential("line1\nline2"), "invalid_credential");
  expectCode(() => normalizeModelCredential("x".repeat(4097)), "invalid_credential");
});

test("derives a model-gateway-specific key and length-prefixed AAD", () => {
  const key = deriveModelCredentialKey(MASTER);
  const imageKey = Buffer.from(
    crypto.hkdfSync(
      "sha256",
      MASTER,
      Buffer.from("sovrel:image-studio:salt:v1", "utf8"),
      Buffer.from("sovrel-image-studio-key-v1", "utf8"),
      32,
    ),
  );
  assert.equal(key.byteLength, 32);
  assert.notDeepEqual(key, imageKey);

  const aad = buildModelCredentialAad(BINDING);
  assert.equal(aad.byteLength, 142);
  assert.equal(
    crypto.createHash("sha256").update(aad).digest("hex"),
    "486f1cdeeb4d3981a3affe1d232bd2d7a2cbc2c531cf71f82bfc4cb6f0cb5dab",
  );
  assert.deepEqual(aad, buildModelCredentialAad({ ...BINDING }));
  assert.notDeepEqual(aad, buildModelCredentialAad({ ...BINDING, credentialRevision: 2 }));
  assert.ok(aad.includes(Buffer.from(BINDING.userId, "utf8")));
  assert.ok(aad.includes(Buffer.from(BINDING.endpointId, "utf8")));
  assert.ok(aad.includes(Buffer.from("HKDF-SHA256-AES-256-GCM", "utf8")));

  expectCode(() => deriveModelCredentialKey(Buffer.alloc(31)), "credential_unavailable");
  expectCode(
    () => buildModelCredentialAad({ ...BINDING, credentialRevision: 0 }),
    "invalid_credential",
  );
});

test("AES-256-GCM round-trips without embedding plaintext and zeroes callback buffers", () => {
  const normalized = normalizeModelCredential(SECRET);
  const envelope = encryptModelCredential(normalized.bytes, BINDING, MASTER);
  normalized.bytes.fill(0);
  assert.match(envelope, /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  assert.equal(envelope.includes(SECRET), false);

  const decrypted = decryptModelCredential(envelope, BINDING, MASTER);
  assert.equal(decrypted.toString("utf8"), SECRET);
  decrypted.fill(0);

  let observed: Buffer | null = null;
  const value = withDecryptedModelCredential(envelope, BINDING, MASTER, (bytes) => {
    observed = bytes;
    return bytes.toString("utf8");
  });
  assert.equal(value, SECRET);
  assert.ok(observed);
  assert.equal((observed as Buffer).every((byte) => byte === 0), true);
});

test("ciphertext, nonce, tag, key, and binding mismatches fail closed as corrupt", () => {
  const normalized = normalizeModelCredential(SECRET);
  const envelope = encryptModelCredential(normalized.bytes, BINDING, MASTER);
  normalized.bytes.fill(0);

  for (const part of [1, 2, 3] as const) {
    expectCode(
      () => decryptModelCredential(mutateEnvelopePart(envelope, part), BINDING, MASTER),
      "credential_corrupt",
    );
  }
  for (const changed of [
    { ...BINDING, userId: "user-b" },
    { ...BINDING, endpointId: "me:v1:00000000-0000-4000-8000-000000000002" },
    { ...BINDING, credentialRevision: 2 },
  ]) {
    expectCode(
      () => decryptModelCredential(envelope, changed, MASTER),
      "credential_corrupt",
    );
  }
  expectCode(
    () => decryptModelCredential(envelope, BINDING, Buffer.alloc(32, 0x6b)),
    "credential_corrupt",
  );
  for (const malformed of ["", "v1.x.y.z", "v2.a.b.c", "v1.a.b", "v1.!!!!.AAAA.AAAA"]) {
    expectCode(
      () => decryptModelCredential(malformed, BINDING, MASTER),
      "credential_corrupt",
    );
  }
});
