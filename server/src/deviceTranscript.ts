import crypto from "node:crypto";

/**
 * Canonical device identity bytes for ADR 0016 D0.
 *
 * `device-public-bundle-v1` is canonical JSON with the exact field order used
 * by `canonicalPublicBundleJson`. The pairing transcript is a separate binary
 * format so signatures never depend on a language's JSON serializer.
 */

export type PairingScopeType = "profile" | "provider" | "host";

export interface PairingScopeEntry {
  type: PairingScopeType;
  id: string;
}

export interface DevicePublicBundle {
  version: "device-public-bundle-v1";
  deviceId: string;
  ed25519PublicKey: string;
  x25519PublicKey: string;
  signingAlgorithm: "Ed25519";
  encryptionAlgorithm: "X25519";
  keyEpoch: number;
  createdAt: number;
}

export const DEVICE_PUBLIC_BUNDLE_VERSION = "device-public-bundle-v1";
export const DEVICE_FINGERPRINT_DOMAIN = "ai-agent-workspace/device-key-fingerprint/v1\0";
export const PAIRING_TRANSCRIPT_DOMAIN = "ai-agent-workspace/device-pairing/v1\0";
export const PAIRING_TRANSCRIPT_KIND = "device-pairing-redeem";
export const PROBE_TRANSCRIPT_DOMAIN = "ai-agent-workspace/device-pairing-probe/v1\0";
export const PROBE_TRANSCRIPT_KIND = "device-pairing-probe";

const MAX_SCOPE_ENTRIES = 100;
const DEVICE_ID_PATTERN =
  /^dev:v1:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const OBJECT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const PUBLIC_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const SIGNATURE_PATTERN = /^[A-Za-z0-9_-]{86}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function lower(value: string): string {
  return value.toLowerCase();
}

function isReservedObjectId(id: string): boolean {
  const normalized = lower(id);
  return normalized === "*" || normalized === "global" || normalized === "secret_bundle";
}

function safeInteger(value: unknown, minimum: number): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum
    ? value
    : null;
}

function isCanonicalPublicKey(value: unknown): value is string {
  if (typeof value !== "string" || !PUBLIC_KEY_PATTERN.test(value)) return false;
  const decoded = Buffer.from(value, "base64url");
  return decoded.length === 32 && decoded.toString("base64url") === value;
}

/**
 * Parse an explicit scope array. Empty arrays are rejected because this slice
 * never treats an empty scope as "all objects". Duplicates collapse and the
 * result is sorted by (type, id) before it reaches the database or transcript.
 */
export function normalizePairingScope(input: unknown): PairingScopeEntry[] | null {
  if (!Array.isArray(input) || input.length === 0 || input.length > MAX_SCOPE_ENTRIES) {
    return null;
  }

  const seen = new Set<string>();
  const entries: PairingScopeEntry[] = [];
  for (const raw of input) {
    if (!isRecord(raw)) return null;
    const type = raw.type;
    const id = raw.id;
    if (type !== "profile" && type !== "provider" && type !== "host") return null;
    if (typeof id !== "string" || !OBJECT_ID_PATTERN.test(id) || isReservedObjectId(id)) {
      return null;
    }
    const key = `${type}\0${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push({ type, id });
  }

  entries.sort((left, right) => {
    if (left.type !== right.type) return left.type < right.type ? -1 : 1;
    if (left.id !== right.id) return left.id < right.id ? -1 : 1;
    return 0;
  });
  return entries;
}

export function canonicalPairingScopeJson(scope: readonly PairingScopeEntry[]): string {
  return JSON.stringify(
    scope.map((entry) => ({ type: entry.type, id: entry.id })),
  );
}

export function parseDevicePublicBundle(input: unknown): DevicePublicBundle | null {
  if (!isRecord(input)) return null;
  if (input.version !== DEVICE_PUBLIC_BUNDLE_VERSION) return null;
  if (typeof input.deviceId !== "string" || !DEVICE_ID_PATTERN.test(input.deviceId)) {
    return null;
  }
  if (
    !isCanonicalPublicKey(input.ed25519PublicKey) ||
    !isCanonicalPublicKey(input.x25519PublicKey)
  ) {
    return null;
  }
  if (input.signingAlgorithm !== "Ed25519" || input.encryptionAlgorithm !== "X25519") {
    return null;
  }
  const keyEpoch = safeInteger(input.keyEpoch, 1);
  const createdAt = safeInteger(input.createdAt, 1);
  if (keyEpoch === null || createdAt === null) return null;

  return {
    version: DEVICE_PUBLIC_BUNDLE_VERSION,
    deviceId: input.deviceId,
    ed25519PublicKey: input.ed25519PublicKey,
    x25519PublicKey: input.x25519PublicKey,
    signingAlgorithm: "Ed25519",
    encryptionAlgorithm: "X25519",
    keyEpoch,
    createdAt,
  };
}

export function canonicalPublicBundleJson(bundle: DevicePublicBundle): string {
  return JSON.stringify({
    version: bundle.version,
    deviceId: bundle.deviceId,
    ed25519PublicKey: bundle.ed25519PublicKey,
    x25519PublicKey: bundle.x25519PublicKey,
    signingAlgorithm: bundle.signingAlgorithm,
    encryptionAlgorithm: bundle.encryptionAlgorithm,
    keyEpoch: bundle.keyEpoch,
    createdAt: bundle.createdAt,
  });
}

export function canonicalPublicBundleBytes(bundle: DevicePublicBundle): Buffer {
  return Buffer.from(canonicalPublicBundleJson(bundle), "utf8");
}

export function deviceKeyFingerprint(bundle: DevicePublicBundle): string {
  return crypto
    .createHash("sha256")
    .update(Buffer.from(DEVICE_FINGERPRINT_DOMAIN, "utf8"))
    .update(canonicalPublicBundleBytes(bundle))
    .digest("hex");
}

function u8(value: number): Buffer {
  const buffer = Buffer.alloc(1);
  buffer.writeUInt8(value, 0);
  return buffer;
}

function u32(value: number): Buffer {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32BE(value, 0);
  return buffer;
}

function u64(value: number): Buffer {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error("transcript integer is out of range");
  }
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64BE(BigInt(value), 0);
  return buffer;
}

function transcriptField(id: number, bytes: Buffer): Buffer {
  return Buffer.concat([u8(id), u32(bytes.length), bytes]);
}

function transcript(domain: string, fields: Buffer[]): Buffer {
  return Buffer.concat([
    Buffer.from(domain, "utf8"),
    u32(fields.length),
    ...fields,
  ]);
}

export interface PairingTranscriptInput {
  intentCodeHash: string;
  publicBundle: DevicePublicBundle;
  scope: readonly PairingScopeEntry[];
  nonce: string;
  issuedAt: number;
}

/**
 * v1 field order: kind, intent_code_hash, device_id, key_fingerprint,
 * public_bundle, scope, nonce, issued_at.
 */
export function buildPairingTranscript(input: PairingTranscriptInput): Buffer {
  const scope = normalizePairingScope(input.scope);
  if (!scope) throw new Error("pairing transcript requires an explicit scope");
  return transcript(PAIRING_TRANSCRIPT_DOMAIN, [
    transcriptField(1, Buffer.from(PAIRING_TRANSCRIPT_KIND, "utf8")),
    transcriptField(2, Buffer.from(input.intentCodeHash, "utf8")),
    transcriptField(3, Buffer.from(input.publicBundle.deviceId, "utf8")),
    transcriptField(4, Buffer.from(deviceKeyFingerprint(input.publicBundle), "utf8")),
    transcriptField(5, canonicalPublicBundleBytes(input.publicBundle)),
    transcriptField(6, Buffer.from(canonicalPairingScopeJson(scope), "utf8")),
    transcriptField(7, Buffer.from(input.nonce, "utf8")),
    transcriptField(8, u64(input.issuedAt)),
  ]);
}

export interface ProbeTranscriptInput {
  requestId: string;
  publicBundle: DevicePublicBundle;
  nonce: string;
  issuedAt: number;
}

/**
 * Probe uses a distinct domain so a redeem signature cannot be replayed as a
 * status query. Field order: kind, request_id, device_id, key_fingerprint,
 * public_bundle, nonce, issued_at.
 */
export function buildProbeTranscript(input: ProbeTranscriptInput): Buffer {
  return transcript(PROBE_TRANSCRIPT_DOMAIN, [
    transcriptField(1, Buffer.from(PROBE_TRANSCRIPT_KIND, "utf8")),
    transcriptField(2, Buffer.from(input.requestId, "utf8")),
    transcriptField(3, Buffer.from(input.publicBundle.deviceId, "utf8")),
    transcriptField(4, Buffer.from(deviceKeyFingerprint(input.publicBundle), "utf8")),
    transcriptField(5, canonicalPublicBundleBytes(input.publicBundle)),
    transcriptField(6, Buffer.from(input.nonce, "utf8")),
    transcriptField(7, u64(input.issuedAt)),
  ]);
}

export function transcriptHash(bytes: Buffer): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

export function verifyEd25519Signature(
  publicKeyBase64Url: string,
  message: Buffer,
  signatureBase64Url: string,
): boolean {
  try {
    if (!isCanonicalPublicKey(publicKeyBase64Url)) return false;
    if (!SIGNATURE_PATTERN.test(signatureBase64Url)) return false;
    const signature = Buffer.from(signatureBase64Url, "base64url");
    if (signature.length !== 64 || signature.toString("base64url") !== signatureBase64Url) {
      return false;
    }
    const key = crypto.createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: publicKeyBase64Url },
      format: "jwk",
    });
    return crypto.verify(null, message, key, signature);
  } catch {
    return false;
  }
}
