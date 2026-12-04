import type { DatabaseSync } from "node:sqlite";

import { db, dbDiagnosticCode, logDbDiagnostic } from "./db/core.js";
import {
  advanceSecretBundleHeader,
  appendSecretBundleAudit,
  ensureSecretBundleSchema,
  getRecipientWrappedKey,
  getSecretBundleById,
  getSecretBundleRevision,
  hasActiveDeviceGrant,
  hasReplayNonceOrTranscript,
  insertSecretBundleHeader,
  insertSecretBundleRevisionAndWraps,
  listRevisionRecipientsMeta,
  listSecretBundleRows,
  readActiveDeviceKey,
  readDeviceEd25519KeyByFingerprint,
  readDeviceRecord,
  readRevisionMetadata,
  recordReplayNonce,
  scopeObjectExistsForOwner,
  type SecretBundleRow,
} from "./db/secretBundles.js";
import type { PairingScopeEntry, PairingScopeType } from "./deviceTranscript.js";
import {
  SECRET_BUNDLE_MAX_PAYLOAD_BYTES,
  SECRET_BUNDLE_MAX_RECIPIENTS,
  SECRET_BUNDLE_PAYLOAD_ALG,
  SECRET_BUNDLE_WRAP_ALG,
  computeCiphertextSha256,
  computePayloadAadSha256,
  computeRecipientsDigest,
  decodeCanonicalBase64Url,
  isSafePositiveInt,
  isValidBundleId,
  isValidDeviceId,
  isValidHex64,
  isValidScopeId,
  isValidScopeType,
  isValidSecretBundleNonce,
  validateAndSortRecipients,
  verifySecretBundleFetchSignature,
  verifySecretBundleManifestSignature,
  type DecodedRecipientWrap,
  type SecretBundleRecipientWrap,
} from "./secretBundleCrypto.js";

/**
 * ADR 0024 SecretBundle v1 service layer:
 * zero-knowledge validation, Ed25519 attribution & fetch auth, 24h replay
 * protection, +-10m clock skew gate, active device + grant checks for sender
 * and every recipient, explicit expectedRevision rekey, single-device envelope
 * isolation, and redacted append-only auditing.
 */

export const SECRET_BUNDLE_CLOCK_SKEW_MS = 10 * 60_000;
export const SECRET_BUNDLE_REPLAY_WINDOW_MS = 24 * 60 * 60_000;
export const SECRET_BUNDLE_LIST_LIMIT = 100;

type FailureStatus = 400 | 403 | 404 | 409;

export interface SecretBundleFailure<Status extends FailureStatus = FailureStatus> {
  ok: false;
  httpStatus: Status;
  code: string;
  error: string;
  currentRevision?: number;
  currentKeyEpoch?: number;
}

export interface SecretBundleWriteSuccess {
  ok: true;
  bundleId: string;
  scopeType: PairingScopeType;
  scopeId: string;
  revision: number;
  keyEpoch: number;
  recipientCount: number;
  aadSha256: string;
  ciphertextSha256: string;
  recipientsDigest: string;
  manifestTranscriptHash: string;
  createdAt: number;
}

export interface SecretBundleEnvelopeSuccess {
  ok: true;
  bundleId: string;
  scopeType: PairingScopeType;
  scopeId: string;
  revision: number;
  keyEpoch: number;
  payloadAlg: typeof SECRET_BUNDLE_PAYLOAD_ALG;
  payloadNonce: string;
  ciphertext: string;
  payloadAuthTag: string;
  aadSha256: string;
  ciphertextSha256: string;
  recipientsDigest: string;
  senderDeviceId: string;
  senderKeyFingerprint: string;
  senderEd25519PublicKey: string;
  manifestNonce: string;
  manifestIssuedAt: number;
  manifestTranscriptHash: string;
  manifestSignature: string;
  wrappedKey: SecretBundleRecipientWrap;
  createdAt: number;
}

interface OwnerSecretBundleBase {
  bundleId: string;
  scopeType: PairingScopeType;
  scopeId: string;
  currentRevision: number;
  currentKeyEpoch: number;
  createdByDeviceId: string;
  senderDeviceId: string;
  senderKeyFingerprint: string;
  recipientCount: number;
  aadSha256: string;
  ciphertextSha256: string;
  recipientsDigest: string;
  manifestTranscriptHash: string;
  createdAt: number;
  updatedAt: number;
}

export interface OwnerSecretBundleSummary extends OwnerSecretBundleBase {
  recipientDeviceIds: string[];
}

export interface OwnerSecretBundleDetail extends OwnerSecretBundleBase {
  recipients: Array<{
    recipientDeviceId: string;
    recipientKeyEpoch: number;
    wrapAlg: typeof SECRET_BUNDLE_WRAP_ALG;
  }>;
}

const FORBIDDEN_PLAINTEXT_KEYS = new Set([
  "plaintext", "secret", "secrets", "secretvalue", "secretvalues", "secretbundleplaintext",
  "apikey", "accesstoken", "refreshtoken", "oauthtoken", "bearertoken", "token",
  "cookie", "cookies", "password", "passphrase", "privatekey", "seed",
  "cek", "kek", "sharedsecret", "authjson", "entries", "credential", "credentials",
  "rawkey", "masterkey",
]);

const FORBIDDEN_PLAINTEXT_KEY_PATTERN =
  /(plaintext|api[_-]?key|access[_-]?token|refresh[_-]?token|oauth[_-]?token|bearer[_-]?token|private[_-]?key|passphrase|password|secret[_-]?value|auth[_-]?json|shared[_-]?secret|cookie)/i;

const CREATE_ALLOWED_KEYS = new Set([
  "bundleId", "scopeType", "scopeId", "keyEpoch", "revision",
  "payloadAlg", "payloadNonce", "ciphertext", "payloadAuthTag",
  "aadSha256", "ciphertextSha256", "recipientsDigest",
  "senderDeviceId", "senderKeyFingerprint", "nonce", "issuedAt",
  "manifestSignature", "recipients",
]);

const REKEY_ALLOWED_KEYS = new Set([...CREATE_ALLOWED_KEYS, "expectedRevision"]);

const RECIPIENT_ALLOWED_KEYS = new Set([
  "recipientDeviceId", "recipientKeyEpoch", "wrapAlg",
  "ephemeralPublicKey", "wrapNonce", "wrappedCek", "wrapAuthTag",
]);

interface AuditContext {
  userId: string;
  deviceId: string;
  requestId: string | null;
  scope: readonly PairingScopeEntry[];
  now: number;
}

function rejection<Status extends FailureStatus>(
  httpStatus: Status,
  code: string,
  error: string,
  extra?: { currentRevision?: number; currentKeyEpoch?: number },
): SecretBundleFailure<Status> {
  return { ok: false, httpStatus, code, error, ...extra };
}

function rollbackDbAndRethrow(database: DatabaseSync, cause: unknown): never {
  try {
    database.exec("ROLLBACK");
  } catch (error) {
    logDbDiagnostic("secret_bundle_tx_rollback", dbDiagnosticCode(error));
  }
  throw cause;
}

function rejectWithAudit<Status extends FailureStatus>(
  database: DatabaseSync,
  audit: AuditContext,
  httpStatus: Status,
  code: string,
  error: string,
  extra?: { currentRevision?: number; currentKeyEpoch?: number },
): SecretBundleFailure<Status> {
  appendSecretBundleAudit(database, {
    actorUserId: audit.userId,
    deviceId: audit.deviceId,
    requestId: audit.requestId,
    action: "secret_bundle_rejected",
    scope: audit.scope,
    result: "rejected",
    at: audit.now,
  });
  database.exec("COMMIT");
  return rejection(httpStatus, code, error, extra);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function containsForbiddenPlaintextKey(value: unknown, depth = 0): string | null {
  if (depth > 16 || value === null || typeof value !== "object") return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = containsForbiddenPlaintextKey(item, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    const normalized = key.toLowerCase().replace(/[_-]/g, "");
    if (FORBIDDEN_PLAINTEXT_KEYS.has(normalized) || FORBIDDEN_PLAINTEXT_KEY_PATTERN.test(key)) {
      return key;
    }
    const hit = containsForbiddenPlaintextKey(nested, depth + 1);
    if (hit) return hit;
  }
  return null;
}

interface ParsedWritePayload {
  bundleId: string;
  scopeType: PairingScopeType;
  scopeId: string;
  keyEpoch: number;
  revision: number;
  expectedRevision?: number;
  payloadAlg: typeof SECRET_BUNDLE_PAYLOAD_ALG;
  payloadNonce: string;
  ciphertext: string;
  payloadAuthTag: string;
  aadSha256: string;
  ciphertextSha256: string;
  recipientsDigest: string;
  senderDeviceId: string;
  senderKeyFingerprint: string;
  nonce: string;
  issuedAt: number;
  manifestSignature: string;
  recipients: DecodedRecipientWrap[];
}

function parseWritePayload(
  raw: unknown,
  mode: "create" | "rekey",
  pathBundleId: string | null,
  now: number,
): { ok: true; data: ParsedWritePayload } | SecretBundleFailure<400> {
  if (!isRecord(raw)) {
    return rejection(400, "secret_bundle_body_invalid", "request body must be a JSON object");
  }
  if (containsForbiddenPlaintextKey(raw)) {
    return rejection(400, "secret_bundle_plaintext_rejected", "plaintext secret or key material fields are forbidden");
  }
  const allowedTopKeys = mode === "create" ? CREATE_ALLOWED_KEYS : REKEY_ALLOWED_KEYS;
  for (const key of Object.keys(raw)) {
    if (!allowedTopKeys.has(key)) {
      return rejection(400, "secret_bundle_unexpected_field", `unexpected field in secret bundle request: ${key}`);
    }
  }

  const bundleId = raw.bundleId ?? pathBundleId;
  if (!isValidBundleId(bundleId)) {
    return rejection(400, "secret_bundle_id_invalid", "bundleId must match sb:v1:<uuid>");
  }
  if (pathBundleId !== null && bundleId !== pathBundleId) {
    return rejection(400, "secret_bundle_id_mismatch", "bundleId must match route parameter");
  }
  if (!isValidScopeType(raw.scopeType) || !isValidScopeId(raw.scopeId)) {
    return rejection(400, "secret_bundle_scope_invalid", "scopeType/scopeId is invalid");
  }
  if (!isSafePositiveInt(raw.keyEpoch, 1) || !isSafePositiveInt(raw.revision, 1)) {
    return rejection(400, "secret_bundle_version_invalid", "keyEpoch and revision must be >= 1");
  }

  let expectedRevision: number | undefined;
  if (mode === "create") {
    if (raw.revision !== 1 || raw.keyEpoch !== 1) {
      return rejection(400, "secret_bundle_initial_version_invalid", "initial bundle creation requires revision=1 and keyEpoch=1");
    }
  } else {
    if (!isSafePositiveInt(raw.expectedRevision, 1)) {
      return rejection(400, "secret_bundle_expected_revision_required", "rekey requires a positive integer expectedRevision");
    }
    expectedRevision = raw.expectedRevision;
  }

  if (raw.payloadAlg !== SECRET_BUNDLE_PAYLOAD_ALG) {
    return rejection(400, "secret_bundle_payload_invalid", "payloadAlg must be AES-256-GCM");
  }
  const payloadNonceRaw = decodeCanonicalBase64Url(raw.payloadNonce, 12);
  const ciphertextRaw = decodeCanonicalBase64Url(raw.ciphertext);
  const payloadAuthTagRaw = decodeCanonicalBase64Url(raw.payloadAuthTag, 16);
  if (
    !payloadNonceRaw || !ciphertextRaw || !payloadAuthTagRaw ||
    ciphertextRaw.length < 1 || ciphertextRaw.length > SECRET_BUNDLE_MAX_PAYLOAD_BYTES
  ) {
    return rejection(400, "secret_bundle_payload_invalid", "payloadNonce, ciphertext, or payloadAuthTag is malformed or out of bounds");
  }
  if (!isValidHex64(raw.aadSha256) || !isValidHex64(raw.ciphertextSha256) || !isValidHex64(raw.recipientsDigest) || !isValidHex64(raw.senderKeyFingerprint)) {
    return rejection(400, "secret_bundle_digest_invalid", "digest or fingerprint must be 64-hex");
  }
  if (!isValidDeviceId(raw.senderDeviceId)) return rejection(400, "secret_bundle_device_invalid", "senderDeviceId is malformed");
  if (!isValidSecretBundleNonce(raw.nonce)) return rejection(400, "secret_bundle_nonce_invalid", "nonce must be 16-128 safe characters");
  if (!isSafePositiveInt(raw.issuedAt, 1) || Math.abs(now - raw.issuedAt) > SECRET_BUNDLE_CLOCK_SKEW_MS) {
    return rejection(400, "secret_bundle_issued_at_out_of_window", "issuedAt is outside the server-authoritative +-10m clock window");
  }
  if (!decodeCanonicalBase64Url(raw.manifestSignature, 64)) {
    return rejection(400, "secret_bundle_signature_malformed", "manifestSignature must be a canonical 64-byte base64url Ed25519 signature");
  }
  if (!Array.isArray(raw.recipients) || raw.recipients.length === 0 || raw.recipients.length > SECRET_BUNDLE_MAX_RECIPIENTS) {
    return rejection(400, "secret_bundle_recipients_invalid", "recipients must contain between 1 and 64 entries");
  }

  const recipientWraps: SecretBundleRecipientWrap[] = [];
  for (const item of raw.recipients) {
    if (!isRecord(item)) return rejection(400, "secret_bundle_recipients_invalid", "each recipient must be an object");
    for (const key of Object.keys(item)) {
      if (!RECIPIENT_ALLOWED_KEYS.has(key)) {
        return rejection(400, "secret_bundle_unexpected_field", `unexpected field in recipient entry: ${key}`);
      }
    }
    recipientWraps.push(item as unknown as SecretBundleRecipientWrap);
  }

  let sortedRecipients: DecodedRecipientWrap[];
  try {
    sortedRecipients = validateAndSortRecipients(recipientWraps);
  } catch (error) {
    return rejection(400, "secret_bundle_recipients_invalid", error instanceof Error ? error.message : "recipient wrap validation failed");
  }

  if (computePayloadAadSha256({ bundleId, scopeType: raw.scopeType, scopeId: raw.scopeId, keyEpoch: raw.keyEpoch, revision: raw.revision }) !== raw.aadSha256) {
    return rejection(400, "secret_bundle_aad_mismatch", "aadSha256 does not match payload AAD");
  }
  if (computeCiphertextSha256(payloadNonceRaw, ciphertextRaw, payloadAuthTagRaw) !== raw.ciphertextSha256) {
    return rejection(400, "secret_bundle_ciphertext_digest_mismatch", "ciphertextSha256 does not match payloadNonce || ciphertext || payloadAuthTag");
  }
  if (computeRecipientsDigest(sortedRecipients.map((entry) => entry.recipient)) !== raw.recipientsDigest) {
    return rejection(400, "secret_bundle_recipients_digest_mismatch", "recipientsDigest does not match canonical sorted recipients");
  }

  return {
    ok: true,
    data: {
      bundleId, scopeType: raw.scopeType, scopeId: raw.scopeId, keyEpoch: raw.keyEpoch,
      revision: raw.revision, expectedRevision, payloadAlg: SECRET_BUNDLE_PAYLOAD_ALG,
      payloadNonce: String(raw.payloadNonce), ciphertext: String(raw.ciphertext),
      payloadAuthTag: String(raw.payloadAuthTag), aadSha256: raw.aadSha256,
      ciphertextSha256: raw.ciphertextSha256, recipientsDigest: raw.recipientsDigest,
      senderDeviceId: raw.senderDeviceId, senderKeyFingerprint: raw.senderKeyFingerprint,
      nonce: raw.nonce, issuedAt: raw.issuedAt, manifestSignature: String(raw.manifestSignature),
      recipients: sortedRecipients,
    },
  };
}

function verifyRecipientsAuthorized(
  database: DatabaseSync,
  auditCtx: AuditContext,
  senderUserId: string,
  scopeType: PairingScopeType,
  scopeId: string,
  recipients: readonly DecodedRecipientWrap[],
): SecretBundleFailure | null {
  for (const item of recipients) {
    const recipient = readDeviceRecord(database, item.recipient.recipientDeviceId);
    if (!recipient) {
      return rejectWithAudit(database, auditCtx, 403, "recipient_device_not_registered", "recipient device is not registered");
    }
    if (recipient.userId !== senderUserId) {
      return rejectWithAudit(database, auditCtx, 403, "recipient_device_forbidden", "recipient device belongs to another owner");
    }
    if (recipient.status !== "active") {
      return rejectWithAudit(database, auditCtx, 403, "recipient_device_revoked", "revoked devices cannot be included in secret bundle recipients");
    }
    const recipientKey = readActiveDeviceKey(database, recipient.id);
    if (!recipientKey || recipientKey.keyEpoch !== item.recipient.recipientKeyEpoch) {
      return rejectWithAudit(database, auditCtx, 409, "recipient_key_epoch_mismatch", "recipientKeyEpoch does not match the device's active key epoch");
    }
    if (!hasActiveDeviceGrant(database, recipient.id, senderUserId, scopeType, scopeId)) {
      return rejectWithAudit(database, auditCtx, 403, "recipient_grant_missing", "recipient device lacks an active grant for the target scope");
    }
  }
  return null;
}

function commitWrite(
  mode: "create" | "rekey",
  rawBody: unknown,
  pathBundleId: string | null,
  options?: { now?: number; database?: DatabaseSync },
): SecretBundleWriteSuccess | SecretBundleFailure {
  const now = options?.now ?? Date.now();
  const database = options?.database ?? db;
  ensureSecretBundleSchema(database);

  const parsed = parseWritePayload(rawBody, mode, pathBundleId, now);
  if (!parsed.ok) return parsed;
  const data = parsed.data;
  const scope: PairingScopeEntry[] = [{ type: data.scopeType, id: data.scopeId }];
  const requestId = `${data.bundleId}@${data.revision}`;

  database.exec("BEGIN IMMEDIATE");
  try {
    const sender = readDeviceRecord(database, data.senderDeviceId);
    if (!sender) {
      database.exec("COMMIT");
      return rejection(403, "device_not_registered", "sender device is not registered");
    }
    const auditCtx: AuditContext = { userId: sender.userId, deviceId: sender.id, requestId, scope, now };

    if (sender.status !== "active") {
      return rejectWithAudit(database, auditCtx, 403, "device_revoked", "sender device has been revoked");
    }
    const senderKey = readActiveDeviceKey(database, sender.id);
    if (
      !senderKey ||
      senderKey.keyFingerprint !== sender.keyFingerprint ||
      senderKey.keyFingerprint !== data.senderKeyFingerprint
    ) {
      return rejectWithAudit(database, auditCtx, 403, "device_key_mismatch", "sender active key fingerprint mismatch");
    }

    const verified = verifySecretBundleManifestSignature(
      senderKey.ed25519PublicKey,
      {
        bundleId: data.bundleId,
        senderDeviceId: data.senderDeviceId,
        senderKeyFingerprint: data.senderKeyFingerprint,
        scopeType: data.scopeType,
        scopeId: data.scopeId,
        revision: data.revision,
        ciphertextSha256: data.ciphertextSha256,
        aadSha256: data.aadSha256,
        recipientsDigest: data.recipientsDigest,
        nonce: data.nonce,
        issuedAt: data.issuedAt,
      },
      data.manifestSignature,
    );
    if (!verified.ok) {
      return rejectWithAudit(database, auditCtx, 403, "secret_bundle_signature_invalid", "manifest Ed25519 signature invalid");
    }
    if (hasReplayNonceOrTranscript(database, now - SECRET_BUNDLE_REPLAY_WINDOW_MS, data.nonce, verified.transcriptHash)) {
      return rejectWithAudit(database, auditCtx, 409, "secret_bundle_replay", "nonce or transcript hash already used");
    }
    if (!scopeObjectExistsForOwner(database, sender.userId, data.scopeType, data.scopeId)) {
      return rejectWithAudit(database, auditCtx, 409, "secret_bundle_scope_object_missing", "target scope object does not exist for this owner");
    }
    if (!hasActiveDeviceGrant(database, sender.id, sender.userId, data.scopeType, data.scopeId)) {
      return rejectWithAudit(database, auditCtx, 403, "device_grant_missing", "sender device lacks an active scope grant");
    }

    const existing = getSecretBundleById(database, data.bundleId);
    if (mode === "create") {
      if (existing) {
        return rejectWithAudit(database, auditCtx, 409, "secret_bundle_already_exists", "secret bundle already exists");
      }
    } else {
      if (!existing) {
        return rejectWithAudit(database, auditCtx, 404, "secret_bundle_not_found", "secret bundle was not found");
      }
      if (existing.userId !== sender.userId) {
        return rejectWithAudit(database, auditCtx, 403, "secret_bundle_forbidden", "secret bundle belongs to another owner");
      }
      if (existing.scopeType !== data.scopeType || existing.scopeId !== data.scopeId) {
        return rejectWithAudit(database, auditCtx, 409, "secret_bundle_scope_mismatch", "rekey cannot change bundle scope");
      }
      if (
        data.expectedRevision !== existing.currentRevision ||
        data.revision !== existing.currentRevision + 1 ||
        data.keyEpoch !== existing.currentKeyEpoch + 1
      ) {
        return rejectWithAudit(
          database,
          auditCtx,
          409,
          "secret_bundle_revision_conflict",
          "rekey expectedRevision/revision/keyEpoch does not match current bundle state",
          { currentRevision: existing.currentRevision, currentKeyEpoch: existing.currentKeyEpoch },
        );
      }
    }

    const recipientFailure = verifyRecipientsAuthorized(
      database,
      auditCtx,
      sender.userId,
      data.scopeType,
      data.scopeId,
      data.recipients,
    );
    if (recipientFailure) return recipientFailure;

    if (mode === "create") {
      insertSecretBundleHeader(database, {
        bundleId: data.bundleId, userId: sender.userId, scopeType: data.scopeType,
        scopeId: data.scopeId, revision: data.revision, keyEpoch: data.keyEpoch,
        createdByDeviceId: sender.id, now,
      });
    } else {
      advanceSecretBundleHeader(database, {
        bundleId: data.bundleId, userId: sender.userId, expectedRevision: data.expectedRevision!,
        revision: data.revision, keyEpoch: data.keyEpoch, now,
      });
    }

    insertSecretBundleRevisionAndWraps(database, {
      bundleId: data.bundleId, revision: data.revision, keyEpoch: data.keyEpoch,
      payloadAlg: data.payloadAlg, payloadNonce: data.payloadNonce, ciphertext: data.ciphertext,
      payloadAuthTag: data.payloadAuthTag, aadSha256: data.aadSha256,
      ciphertextSha256: data.ciphertextSha256, recipientsDigest: data.recipientsDigest,
      senderDeviceId: data.senderDeviceId, senderKeyFingerprint: data.senderKeyFingerprint,
      manifestNonce: data.nonce, manifestIssuedAt: data.issuedAt,
      manifestTranscriptHash: verified.transcriptHash, manifestSignature: data.manifestSignature,
      recipients: data.recipients.map((entry) => entry.recipient), createdAt: now,
    });
    recordReplayNonce(database, {
      kind: "manifest", deviceId: sender.id, nonce: data.nonce,
      transcriptHash: verified.transcriptHash, recordedAt: now,
    });
    appendSecretBundleAudit(database, {
      actorUserId: sender.userId, deviceId: sender.id, requestId, scope, at: now,
      action: mode === "create" ? "secret_bundle_create" : "secret_bundle_rekey",
      result: mode === "create" ? "created" : "rekeyed",
    });

    database.exec("COMMIT");
    return {
      ok: true, bundleId: data.bundleId, scopeType: data.scopeType, scopeId: data.scopeId,
      revision: data.revision, keyEpoch: data.keyEpoch, recipientCount: data.recipients.length,
      aadSha256: data.aadSha256, ciphertextSha256: data.ciphertextSha256,
      recipientsDigest: data.recipientsDigest, manifestTranscriptHash: verified.transcriptHash,
      createdAt: now,
    };
  } catch (error) {
    rollbackDbAndRethrow(database, error);
  }
}

export function createSecretBundle(
  rawBody: unknown,
  options?: { now?: number; database?: DatabaseSync },
): SecretBundleWriteSuccess | SecretBundleFailure {
  return commitWrite("create", rawBody, null, options);
}

export function rekeySecretBundle(
  bundleId: string,
  rawBody: unknown,
  options?: { now?: number; database?: DatabaseSync },
): SecretBundleWriteSuccess | SecretBundleFailure {
  return commitWrite("rekey", rawBody, bundleId, options);
}

export interface FetchSecretBundleEnvelopeInput {
  bundleId: string;
  revision?: number;
  deviceId: string;
  signature: string;
  nonce: string;
  issuedAt: number;
  now?: number;
  database?: DatabaseSync;
}

export function fetchSecretBundleEnvelope(
  input: FetchSecretBundleEnvelopeInput,
): SecretBundleEnvelopeSuccess | SecretBundleFailure {
  const now = input.now ?? Date.now();
  const database = input.database ?? db;
  ensureSecretBundleSchema(database);

  if (!isValidBundleId(input.bundleId)) {
    return rejection(400, "secret_bundle_id_invalid", "bundleId must match sb:v1:<uuid>");
  }
  const requestedRevision = input.revision ?? 0;
  if (!isSafePositiveInt(requestedRevision, 0)) {
    return rejection(400, "secret_bundle_revision_invalid", "revision must be a non-negative integer");
  }
  if (!isValidDeviceId(input.deviceId)) {
    return rejection(400, "secret_bundle_device_invalid", "x-device-id header is missing or malformed");
  }
  if (!isValidSecretBundleNonce(input.nonce)) {
    return rejection(400, "secret_bundle_nonce_invalid", "x-device-nonce header is invalid");
  }
  if (!isSafePositiveInt(input.issuedAt, 1) || Math.abs(now - input.issuedAt) > SECRET_BUNDLE_CLOCK_SKEW_MS) {
    return rejection(400, "secret_bundle_issued_at_out_of_window", "x-device-issued-at is outside the server-authoritative +-10m clock window");
  }
  if (!decodeCanonicalBase64Url(input.signature, 64)) {
    return rejection(400, "secret_bundle_signature_malformed", "x-device-signature must be a canonical 64-byte base64url Ed25519 signature");
  }

  database.exec("BEGIN IMMEDIATE");
  try {
    const device = readDeviceRecord(database, input.deviceId);
    if (!device) {
      database.exec("COMMIT");
      return rejection(403, "device_not_registered", "requesting device is not registered");
    }
    const bundle = getSecretBundleById(database, input.bundleId);
    const scopeForAudit: PairingScopeEntry[] =
      bundle && bundle.userId === device.userId ? [{ type: bundle.scopeType, id: bundle.scopeId }] : [];
    const auditReqId = requestedRevision > 0 ? `${input.bundleId}@${requestedRevision}` : input.bundleId;
    const auditCtx: AuditContext = { userId: device.userId, deviceId: device.id, requestId: auditReqId, scope: scopeForAudit, now };

    if (device.status !== "active") {
      return rejectWithAudit(database, auditCtx, 403, "device_revoked", "device has been revoked");
    }
    const deviceKey = readActiveDeviceKey(database, device.id);
    if (!deviceKey || deviceKey.keyFingerprint !== device.keyFingerprint) {
      return rejectWithAudit(database, auditCtx, 403, "device_key_mismatch", "requesting device has no matching active key");
    }
    const verified = verifySecretBundleFetchSignature(
      deviceKey.ed25519PublicKey,
      {
        bundleId: input.bundleId,
        revision: requestedRevision,
        deviceId: input.deviceId,
        nonce: input.nonce,
        issuedAt: input.issuedAt,
      },
      input.signature,
    );
    if (!verified.ok) {
      return rejectWithAudit(database, auditCtx, 403, "secret_bundle_signature_invalid", "fetch Ed25519 signature invalid");
    }
    if (hasReplayNonceOrTranscript(database, now - SECRET_BUNDLE_REPLAY_WINDOW_MS, input.nonce, verified.transcriptHash)) {
      return rejectWithAudit(database, auditCtx, 409, "secret_bundle_replay", "fetch nonce or transcript hash already used");
    }
    if (!bundle) {
      return rejectWithAudit(database, auditCtx, 404, "secret_bundle_not_found", "secret bundle was not found");
    }
    if (bundle.userId !== device.userId) {
      return rejectWithAudit(database, auditCtx, 403, "secret_bundle_forbidden", "secret bundle belongs to another owner");
    }
    const bundleScope: PairingScopeEntry[] = [{ type: bundle.scopeType, id: bundle.scopeId }];
    if (!hasActiveDeviceGrant(database, device.id, bundle.userId, bundle.scopeType, bundle.scopeId)) {
      return rejectWithAudit(database, { ...auditCtx, scope: bundleScope }, 403, "device_grant_missing", "device lacks an active grant for this scope");
    }

    const targetRevision = requestedRevision === 0 ? bundle.currentRevision : requestedRevision;
    const targetAuditCtx: AuditContext = {
      userId: device.userId,
      deviceId: device.id,
      requestId: `${bundle.id}@${targetRevision}`,
      scope: bundleScope,
      now,
    };
    const revRow = getSecretBundleRevision(database, bundle.id, targetRevision);
    if (!revRow) {
      return rejectWithAudit(database, targetAuditCtx, 404, "secret_bundle_revision_not_found", "secret bundle revision not found");
    }
    const wrappedRow = getRecipientWrappedKey(database, bundle.id, targetRevision, device.id);
    if (!wrappedRow) {
      return rejectWithAudit(database, targetAuditCtx, 403, "secret_bundle_not_recipient", "device is not an authorized recipient for this secret bundle revision");
    }

    const senderEd25519PublicKey = readDeviceEd25519KeyByFingerprint(
      database,
      revRow.senderDeviceId,
      revRow.senderKeyFingerprint,
    );
    if (!senderEd25519PublicKey) throw new Error("stored sender device public key is missing");

    recordReplayNonce(database, {
      kind: "fetch", deviceId: device.id, nonce: input.nonce,
      transcriptHash: verified.transcriptHash, recordedAt: now,
    });
    appendSecretBundleAudit(database, {
      actorUserId: bundle.userId, deviceId: device.id,
      requestId: `${bundle.id}@${targetRevision}`, action: "secret_bundle_fetch",
      scope: bundleScope, result: "fetched", at: now,
    });

    database.exec("COMMIT");
    return {
      ok: true, bundleId: bundle.id, scopeType: bundle.scopeType, scopeId: bundle.scopeId,
      revision: revRow.revision, keyEpoch: revRow.keyEpoch, payloadAlg: revRow.payloadAlg,
      payloadNonce: revRow.payloadNonce, ciphertext: revRow.ciphertext,
      payloadAuthTag: revRow.payloadAuthTag, aadSha256: revRow.aadSha256,
      ciphertextSha256: revRow.ciphertextSha256, recipientsDigest: revRow.recipientsDigest,
      senderDeviceId: revRow.senderDeviceId, senderKeyFingerprint: revRow.senderKeyFingerprint,
      senderEd25519PublicKey, manifestNonce: revRow.manifestNonce,
      manifestIssuedAt: revRow.manifestIssuedAt,
      manifestTranscriptHash: revRow.manifestTranscriptHash,
      manifestSignature: revRow.manifestSignature,
      wrappedKey: {
        recipientDeviceId: wrappedRow.recipientDeviceId,
        recipientKeyEpoch: wrappedRow.recipientKeyEpoch,
        wrapAlg: wrappedRow.wrapAlg,
        ephemeralPublicKey: wrappedRow.ephemeralPublicKey,
        wrapNonce: wrappedRow.wrapNonce,
        wrappedCek: wrappedRow.wrappedCek,
        wrapAuthTag: wrappedRow.wrapAuthTag,
      },
      createdAt: revRow.createdAt,
    };
  } catch (error) {
    rollbackDbAndRethrow(database, error);
  }
}

function buildOwnerMetaBase(
  database: DatabaseSync,
  bundle: SecretBundleRow,
): {
  base: OwnerSecretBundleBase;
  recipients: OwnerSecretBundleDetail["recipients"];
} {
  const meta = readRevisionMetadata(database, bundle.id, bundle.currentRevision);
  const recipients = listRevisionRecipientsMeta(database, bundle.id, bundle.currentRevision);
  return {
    recipients,
    base: {
      bundleId: bundle.id, scopeType: bundle.scopeType, scopeId: bundle.scopeId,
      currentRevision: bundle.currentRevision, currentKeyEpoch: bundle.currentKeyEpoch,
      createdByDeviceId: bundle.createdByDeviceId, senderDeviceId: meta.senderDeviceId,
      senderKeyFingerprint: meta.senderKeyFingerprint, recipientCount: recipients.length,
      aadSha256: meta.aadSha256, ciphertextSha256: meta.ciphertextSha256,
      recipientsDigest: meta.recipientsDigest, manifestTranscriptHash: meta.manifestTranscriptHash,
      createdAt: bundle.createdAt, updatedAt: bundle.updatedAt,
    },
  };
}

/** Owner read-only metadata list; never returns ciphertext, wrappedKey, or signature. */
export function listOwnerSecretBundles(
  userId: string,
  filter?: { scopeType?: PairingScopeType; scopeId?: string; database?: DatabaseSync },
): OwnerSecretBundleSummary[] {
  const database = filter?.database ?? db;
  ensureSecretBundleSchema(database);
  return listSecretBundleRows(database, userId, SECRET_BUNDLE_LIST_LIMIT, filter).map((bundle) => {
    const { base, recipients } = buildOwnerMetaBase(database, bundle);
    return { ...base, recipientDeviceIds: recipients.map((entry) => entry.recipientDeviceId) };
  });
}

/** Owner read-only single bundle metadata; never returns ciphertext, wrappedKey, or signature. */
export function getOwnerSecretBundle(
  userId: string,
  bundleId: string,
  options?: { database?: DatabaseSync },
): { ok: true; bundle: OwnerSecretBundleDetail } | SecretBundleFailure<400 | 404> {
  const database = options?.database ?? db;
  ensureSecretBundleSchema(database);
  if (!isValidBundleId(bundleId)) {
    return rejection(400, "secret_bundle_id_invalid", "bundleId must match sb:v1:<uuid>");
  }
  const bundle = getSecretBundleById(database, bundleId);
  if (!bundle || bundle.userId !== userId) {
    return rejection(404, "secret_bundle_not_found", "secret bundle was not found");
  }
  const { base, recipients } = buildOwnerMetaBase(database, bundle);
  return { ok: true, bundle: { ...base, recipients } };
}
