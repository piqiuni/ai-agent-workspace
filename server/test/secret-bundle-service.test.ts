import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import express, { type Request, type Response } from "express";
import { listenOnEphemeralPort } from "./ephemeral-port.js";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-hub-secret-bundle-"));
process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = crypto.randomBytes(32).toString("hex");

const db = await import("../src/db.js");
const auth = await import("../src/auth.js");
const env = await import("../src/env.js");
const csrf = await import("../src/csrf.js");
const pairing = await import("../src/devicePairing.js");
const registry = await import("../src/deviceRegistry.js");
const transcript = await import("../src/deviceTranscript.js");
const sbCrypto = await import("../src/secretBundleCrypto.js");
const sbDb = await import("../src/db/secretBundles.js");
const { authRouter } = await import("../src/routes/auth.js");
const { secretBundlesRouter } = await import("../src/routes/secretBundles.js");

env.env.host = "127.0.0.1";
env.env.remoteSecurityMode = "loopback-dev";

type PairingScopeEntry = transcript.PairingScopeEntry;
type DerivedDevice = sbCrypto.DerivedDeviceIdentityKeys;

function createUser(label: string): db.User {
  return db.createUser({
    id: crypto.randomUUID(),
    username: `${label}-${crypto.randomBytes(4).toString("hex")}`,
    passwordHash: "unused-password-hash",
    role: "member",
  });
}

function sessionCookie(user: db.User): string {
  return `ch_session=${auth.createSessionToken(user.id)}`;
}

function addHost(user: db.User, name: string): db.HostRow {
  return db.insertHost(user.id, `${name}-${crypto.randomBytes(4).toString("hex")}`, {
    name,
    kind: "local",
    providers: ["codex"],
  });
}

function makeDevice(seedByte?: number): DerivedDevice {
  const seed = seedByte === undefined ? crypto.randomBytes(32) : Buffer.alloc(32, seedByte);
  return sbCrypto.deriveDeviceIdentityFromSeed({
    seed,
    deviceId: `dev:v1:${crypto.randomUUID()}`,
    keyEpoch: 1,
    createdAt: Date.now(),
  });
}

function registerApprovedDevice(
  user: db.User,
  device: DerivedDevice,
  scope: PairingScopeEntry[],
): void {
  const intent = pairing.createPairingIntent(user.id, scope);
  assert.equal(intent.ok, true);
  if (!intent.ok) throw new Error("intent failed");
  const nonce = crypto.randomBytes(18).toString("base64url");
  const issuedAt = Date.now();
  const redeemTranscript = transcript.buildPairingTranscript({
    intentCodeHash: pairing.hashPairingCode(intent.intent.code),
    publicBundle: device.bundle,
    scope,
    nonce,
    issuedAt,
  });
  const redeemed = pairing.redeemPairingRequest({
    code: intent.intent.code,
    publicBundle: device.bundle,
    requestedScope: scope,
    signature: sbCrypto.signTranscriptWithEd25519(device.ed25519PrivateKey, redeemTranscript),
    nonce,
    issuedAt,
  });
  assert.equal(redeemed.ok, true);
  if (!redeemed.ok) throw new Error("redeem failed");
  const approved = registry.approvePairingRequest({
    requestId: redeemed.requestId,
    actorUserId: user.id,
    approvedScope: scope,
  });
  assert.equal(approved.ok, true);
}

function buildSignedBundleBody(input: {
  bundleId: string;
  scopeType: transcript.PairingScopeType;
  scopeId: string;
  keyEpoch: number;
  revision: number;
  expectedRevision?: number;
  sender: DerivedDevice;
  recipients: DerivedDevice[];
  plaintextEntries: Array<{ name: string; kind: string; value: string }>;
  nonce?: string;
  issuedAt?: number;
  recipientKeyEpochOverride?: number;
}) {
  const cek = crypto.randomBytes(32);
  const payloadNonce = crypto.randomBytes(12);
  const plaintext = Buffer.from(
    JSON.stringify({
      version: sbCrypto.SECRET_BUNDLE_PAYLOAD_VERSION,
      entries: input.plaintextEntries,
    }),
    "utf8",
  );
  const sealed = sbCrypto.sealSecretBundlePayload({
    cek,
    payloadNonce,
    plaintext,
    aadInput: {
      bundleId: input.bundleId,
      scopeType: input.scopeType,
      scopeId: input.scopeId,
      keyEpoch: input.keyEpoch,
      revision: input.revision,
    },
  });
  const recipientWraps = input.recipients.map((rec) =>
    sbCrypto.wrapCekForRecipient({
      cek,
      recipientX25519PublicKey: rec.bundle.x25519PublicKey,
      bundleId: input.bundleId,
      recipientDeviceId: rec.bundle.deviceId,
      keyEpoch: input.keyEpoch,
      recipientKeyEpoch: input.recipientKeyEpochOverride ?? rec.bundle.keyEpoch,
    }).recipient,
  );
  const recipientsDigest = sbCrypto.computeRecipientsDigest(recipientWraps);
  const nonce = input.nonce ?? `nonce-sb-${crypto.randomBytes(12).toString("hex")}`;
  const issuedAt = input.issuedAt ?? Date.now();
  const manifestTranscript = sbCrypto.buildSecretBundleManifestTranscript({
    bundleId: input.bundleId,
    senderDeviceId: input.sender.bundle.deviceId,
    senderKeyFingerprint: input.sender.keyFingerprint,
    scopeType: input.scopeType,
    scopeId: input.scopeId,
    revision: input.revision,
    ciphertextSha256: sealed.ciphertextSha256,
    aadSha256: sealed.aadSha256,
    recipientsDigest,
    nonce,
    issuedAt,
  });
  const manifestSignature = sbCrypto.signTranscriptWithEd25519(
    input.sender.ed25519PrivateKey,
    manifestTranscript,
  );
  const body: Record<string, unknown> = {
    bundleId: input.bundleId,
    scopeType: input.scopeType,
    scopeId: input.scopeId,
    keyEpoch: input.keyEpoch,
    revision: input.revision,
    payloadAlg: sbCrypto.SECRET_BUNDLE_PAYLOAD_ALG,
    payloadNonce: sbCrypto.encodeBase64Url(payloadNonce),
    ciphertext: sbCrypto.encodeBase64Url(sealed.ciphertext),
    payloadAuthTag: sbCrypto.encodeBase64Url(sealed.payloadAuthTag),
    aadSha256: sealed.aadSha256,
    ciphertextSha256: sealed.ciphertextSha256,
    recipientsDigest,
    senderDeviceId: input.sender.bundle.deviceId,
    senderKeyFingerprint: input.sender.keyFingerprint,
    nonce,
    issuedAt,
    manifestSignature,
    recipients: recipientWraps,
  };
  if (input.expectedRevision !== undefined) {
    body.expectedRevision = input.expectedRevision;
  }
  return { body, cek, nonce, manifestSignature, ciphertext: body.ciphertext as string };
}

function buildFetchHeaders(input: {
  bundleId: string;
  revision?: number;
  device: DerivedDevice;
  nonce?: string;
  issuedAt?: number;
}): Record<string, string> {
  const nonce = input.nonce ?? `nonce-fetch-${crypto.randomBytes(12).toString("hex")}`;
  const issuedAt = input.issuedAt ?? Date.now();
  const rev = input.revision ?? 0;
  const fetchTranscript = sbCrypto.buildSecretBundleFetchTranscript({
    bundleId: input.bundleId,
    revision: rev,
    deviceId: input.device.bundle.deviceId,
    nonce,
    issuedAt,
  });
  const sig = sbCrypto.signTranscriptWithEd25519(input.device.ed25519PrivateKey, fetchTranscript);
  return {
    "x-device-id": input.device.bundle.deviceId,
    "x-device-signature": sig,
    "x-device-nonce": nonce,
    "x-device-issued-at": String(issuedAt),
  };
}

const app = express();
app.use(express.json());
app.use((req: Request, _res, next) => {
  const header = req.headers.cookie;
  const cookies: Record<string, string> = {};
  if (header) {
    for (const part of header.split(";")) {
      const separator = part.indexOf("=");
      if (separator < 0) continue;
      cookies[part.slice(0, separator).trim()] = part.slice(separator + 1).trim();
    }
  }
  (req as Request & { cookies: Record<string, string> }).cookies = cookies;
  next();
});
app.use(csrf.csrfProtection);
app.use("/api/auth", authRouter);
app.use("/api/secret-bundles", secretBundlesRouter);
app.use((_error: unknown, _req: Request, res: Response) => {
  res.status(500).json({ error: "internal error", code: "internal_error" });
});

const server = createServer(app);
const { url: base } = await listenOnEphemeralPort(() => server);

async function call(
  pathname: string,
  init: { method?: string; body?: unknown; cookie?: string; headers?: Record<string, string> } = {},
) {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  if (init.cookie) headers.cookie = init.cookie;
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`${base}${pathname}`, {
    method: init.method ?? "GET",
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* keep raw text */
  }
  return {
    status: response.status,
    body,
    text,
    cacheControl: response.headers.get("cache-control"),
    setCookies: response.headers.getSetCookie?.() ?? [],
  };
}

test("SecretBundle v1 service & HTTP contract", async (t) => {
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      db.db.close();
    } catch {
      /* already closed */
    }
    try {
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
    } catch {
      /* windows handle delay */
    }
  });

  await t.test("lossless device_audit CHECK migration preserves legacy rows", () => {
    const legacyDb = new DatabaseSync(":memory:");
    legacyDb.exec("PRAGMA foreign_keys = ON;");
    legacyDb.exec(`
      CREATE TABLE users (id TEXT PRIMARY KEY);
      CREATE TABLE devices (id TEXT PRIMARY KEY);
      CREATE TABLE device_audit (
        id TEXT PRIMARY KEY,
        actor_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        device_id TEXT NOT NULL,
        request_id TEXT,
        action TEXT NOT NULL CHECK (action IN ('approve', 'deny', 'revoke')),
        scope_json TEXT NOT NULL,
        result TEXT NOT NULL CHECK (result IN ('approved', 'denied', 'revoked')),
        at INTEGER NOT NULL
      );
      INSERT INTO users (id) VALUES ('u1');
      INSERT INTO device_audit VALUES ('a1', 'u1', 'dev:v1:00000000-0000-4000-8000-000000000001', 'r1', 'approve', '[]', 'approved', 100);
    `);

    sbDb.ensureSecretBundleSchema(legacyDb);
    sbDb.ensureSecretBundleSchema(legacyDb); // idempotent second call

    sbDb.appendSecretBundleAudit(legacyDb, {
      actorUserId: "u1",
      deviceId: "dev:v1:00000000-0000-4000-8000-000000000001",
      requestId: "sb:v1:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee@1",
      action: "secret_bundle_create",
      scope: [{ type: "provider", id: "codex" }],
      result: "created",
      at: 200,
    });
    const rows = legacyDb
      .prepare("SELECT id, action, result FROM device_audit ORDER BY at ASC")
      .all() as Array<{ id: string; action: string; result: string }>;
    assert.equal(rows.length, 2);
    assert.deepEqual({ ...rows[0] }, { id: "a1", action: "approve", result: "approved" });
    assert.equal(rows[1]?.action, "secret_bundle_create");
    assert.equal(rows[1]?.result, "created");
    legacyDb.close();
  });

  await t.test("end-to-end seal, upload, envelope fetch, local verify & unseal, and owner metadata isolation", async () => {
    const owner = createUser("sb-e2e");
    const otherOwner = createUser("sb-other");
    const hostA = addHost(owner, "host-a").id;
    const scope: PairingScopeEntry[] = [{ type: "host", id: hostA }];
    const devA = makeDevice();
    const devB = makeDevice();
    registerApprovedDevice(owner, devA, scope);
    registerApprovedDevice(owner, devB, scope);

    const bundleId = `sb:v1:${crypto.randomUUID()}`;
    const secretVal = "sk-e2e-never-stored-plaintext-9999";
    const createdPayload = buildSignedBundleBody({
      bundleId,
      scopeType: "host",
      scopeId: hostA,
      keyEpoch: 1,
      revision: 1,
      sender: devA,
      recipients: [devB, devA], // intentionally unsorted to prove canonical sorting
      plaintextEntries: [{ name: "OPENAI_API_KEY", kind: "api_key", value: secretVal }],
    });

    const created = await call("/api/secret-bundles", { method: "POST", body: createdPayload.body });
    assert.equal(created.status, 201);
    assert.equal(created.cacheControl, "no-store");
    assert.equal(created.setCookies.length, 0);
    const createdJson = created.body as Record<string, unknown>;
    assert.equal(createdJson.bundleId, bundleId);
    assert.equal(createdJson.revision, 1);
    assert.equal(createdJson.keyEpoch, 1);
    assert.equal(createdJson.recipientCount, 2);

    // Owner metadata list & detail never leak ciphertext, wrappedKey, or signature
    const ownerList = await call(`/api/secret-bundles?scopeType=host&scopeId=${hostA}`, {
      cookie: sessionCookie(owner),
    });
    assert.equal(ownerList.status, 200);
    assert.equal(ownerList.cacheControl, "no-store");
    const listBody = ownerList.body as { bundles: Array<Record<string, unknown>> };
    assert.equal(listBody.bundles.length, 1);
    assert.equal(listBody.bundles[0]?.bundleId, bundleId);
    for (const forbidden of [
      "ciphertext",
      "wrappedKey",
      "wrappedCek",
      "payloadNonce",
      "payloadAuthTag",
      "manifestSignature",
      createdPayload.ciphertext,
      createdPayload.manifestSignature,
      secretVal,
    ]) {
      if (forbidden === "ciphertext") {
        // ciphertextSha256 is allowed; raw "ciphertext": must not exist
        assert.equal(ownerList.text.includes('"ciphertext"'), false);
      } else {
        assert.equal(ownerList.text.includes(forbidden), false);
      }
    }

    const ownerDetail = await call(`/api/secret-bundles/${bundleId}`, {
      cookie: sessionCookie(owner),
    });
    assert.equal(ownerDetail.status, 200);
    assert.equal(ownerDetail.cacheControl, "no-store");
    assert.equal(ownerDetail.text.includes('"ciphertext"'), false);
    assert.equal(ownerDetail.text.includes('"wrappedKey"'), false);
    assert.equal(ownerDetail.text.includes(createdPayload.manifestSignature), false);

    // Another owner gets 404
    const foreignDetail = await call(`/api/secret-bundles/${bundleId}`, {
      cookie: sessionCookie(otherOwner),
    });
    assert.equal(foreignDetail.status, 404);
    assert.equal((await call(`/api/secret-bundles/${bundleId}`)).status, 401);

    // Device B fetches envelope -> receives ONLY its own wrappedKey, verifies sender signature, and decrypts
    const fetchRes = await call(`/api/secret-bundles/${bundleId}/envelope`, {
      headers: buildFetchHeaders({ bundleId, device: devB }),
    });
    assert.equal(fetchRes.status, 200);
    assert.equal(fetchRes.cacheControl, "no-store");
    assert.equal(fetchRes.setCookies.length, 0);
    const envelope = fetchRes.body as Record<string, unknown>;
    const wrappedKey = envelope.wrappedKey as sbCrypto.SecretBundleRecipientWrap;
    assert.equal(wrappedKey.recipientDeviceId, devB.bundle.deviceId);
    assert.equal("recipients" in envelope, false);
    assert.equal(fetchRes.text.includes(devA.bundle.deviceId), true); // senderDeviceId only, NOT devA wrappedKey

    // Local recipient verification of sender's Ed25519 signature + decryption
    const senderVerify = sbCrypto.verifySecretBundleManifestSignature(
      String(envelope.senderEd25519PublicKey),
      {
        bundleId: String(envelope.bundleId),
        senderDeviceId: String(envelope.senderDeviceId),
        senderKeyFingerprint: String(envelope.senderKeyFingerprint),
        scopeType: envelope.scopeType as transcript.PairingScopeType,
        scopeId: String(envelope.scopeId),
        revision: Number(envelope.revision),
        ciphertextSha256: String(envelope.ciphertextSha256),
        aadSha256: String(envelope.aadSha256),
        recipientsDigest: String(envelope.recipientsDigest),
        nonce: String(envelope.manifestNonce),
        issuedAt: Number(envelope.manifestIssuedAt),
      },
      String(envelope.manifestSignature),
    );
    assert.equal(senderVerify.ok, true);

    const unwrappedCek = sbCrypto.unwrapCekForRecipient({
      recipientX25519PrivateKey: devB.x25519PrivateKey,
      recipientX25519PublicKey: devB.bundle.x25519PublicKey,
      bundleId,
      keyEpoch: Number(envelope.keyEpoch),
      wrappedKey,
    });
    const decrypted = sbCrypto.openSecretBundlePayload({
      cek: unwrappedCek,
      payloadNonce: sbCrypto.decodeCanonicalBase64Url(envelope.payloadNonce, 12)!,
      ciphertext: sbCrypto.decodeCanonicalBase64Url(envelope.ciphertext)!,
      payloadAuthTag: sbCrypto.decodeCanonicalBase64Url(envelope.payloadAuthTag, 16)!,
      aadInput: {
        bundleId,
        scopeType: "host",
        scopeId: hostA,
        keyEpoch: Number(envelope.keyEpoch),
        revision: Number(envelope.revision),
      },
    });
    const parsedPayload = JSON.parse(decrypted.toString("utf8")) as sbCrypto.SecretBundlePayloadV1;
    assert.equal(parsedPayload.entries[0]?.value, secretVal);

    // Database and audit must NEVER store plaintext secret, CEK, or signature in audit
    const audits = db.db
      .prepare("SELECT * FROM device_audit WHERE actor_user_id = ?")
      .all(owner.id) as Record<string, unknown>[];
    const auditBlob = JSON.stringify(audits);
    assert.equal(auditBlob.includes(secretVal), false);
    assert.equal(auditBlob.includes(createdPayload.ciphertext), false);
    assert.equal(auditBlob.includes(createdPayload.manifestSignature), false);
    assert.equal(auditBlob.includes(wrappedKey.wrappedCek), false);
    assert.equal(auditBlob.includes(createdPayload.nonce), false);
    assert.ok(audits.some((row) => row.action === "secret_bundle_create" && row.result === "created"));
    assert.ok(audits.some((row) => row.action === "secret_bundle_fetch" && row.result === "fetched"));
  });

  await t.test("rejects plaintext/unexpected fields, tampering, replay, and clock skew", async () => {
    const owner = createUser("sb-gates");
    const hostA = addHost(owner, "host-a").id;
    const scope: PairingScopeEntry[] = [{ type: "host", id: hostA }];
    const devA = makeDevice();
    registerApprovedDevice(owner, devA, scope);

    const bundleId = `sb:v1:${crypto.randomUUID()}`;
    const valid = buildSignedBundleBody({
      bundleId,
      scopeType: "host",
      scopeId: hostA,
      keyEpoch: 1,
      revision: 1,
      sender: devA,
      recipients: [devA],
      plaintextEntries: [{ name: "API_KEY", kind: "api_key", value: "sk-secret" }],
    });

    // Plaintext / forbidden keys rejected with 400 secret_bundle_plaintext_rejected
    for (const badField of [
      { plaintext: "sk-leak" },
      { cek: "deadbeef" },
      { apiKey: "sk-leak" },
      { secret: "nope" },
      { entries: [] },
    ]) {
      const res = await call("/api/secret-bundles", {
        method: "POST",
        body: { ...valid.body, ...badField },
      });
      assert.equal(res.status, 400);
      assert.equal((res.body as { code?: string }).code, "secret_bundle_plaintext_rejected");
    }

    // Unexpected unknown field rejected with 400 secret_bundle_unexpected_field
    const unexpected = await call("/api/secret-bundles", {
      method: "POST",
      body: { ...valid.body, extraNote: "not-in-whitelist" },
    });
    assert.equal(unexpected.status, 400);
    assert.equal((unexpected.body as { code?: string }).code, "secret_bundle_unexpected_field");

    // Clock skew (> 10 minutes) rejected
    const skewed = buildSignedBundleBody({
      bundleId,
      scopeType: "host",
      scopeId: hostA,
      keyEpoch: 1,
      revision: 1,
      sender: devA,
      recipients: [devA],
      plaintextEntries: [{ name: "K", kind: "api_key", value: "v" }],
      issuedAt: Date.now() - 15 * 60_000,
    });
    const skewRes = await call("/api/secret-bundles", { method: "POST", body: skewed.body });
    assert.equal(skewRes.status, 400);
    assert.equal((skewRes.body as { code?: string }).code, "secret_bundle_issued_at_out_of_window");

    // Tampered manifest signature rejected (403)
    const badSig = `A${valid.manifestSignature.slice(1)}`;
    const sigRes = await call("/api/secret-bundles", {
      method: "POST",
      body: {
        ...valid.body,
        manifestSignature: badSig === valid.manifestSignature ? `B${valid.manifestSignature.slice(1)}` : badSig,
      },
    });
    assert.equal(sigRes.status, 403);
    assert.equal((sigRes.body as { code?: string }).code, "secret_bundle_signature_invalid");

    // Valid upload succeeds, then replay of same nonce/transcript returns 409
    assert.equal((await call("/api/secret-bundles", { method: "POST", body: valid.body })).status, 201);
    const replay = await call("/api/secret-bundles", { method: "POST", body: valid.body });
    assert.equal(replay.status, 409);
    assert.equal((replay.body as { code?: string }).code, "secret_bundle_replay");

    // Fetch replay also returns 409
    const fetchHeaders = buildFetchHeaders({ bundleId, device: devA });
    assert.equal((await call(`/api/secret-bundles/${bundleId}/envelope`, { headers: fetchHeaders })).status, 200);
    const fetchReplay = await call(`/api/secret-bundles/${bundleId}/envelope`, { headers: fetchHeaders });
    assert.equal(fetchReplay.status, 409);
    assert.equal((fetchReplay.body as { code?: string }).code, "secret_bundle_replay");
  });

  await t.test("enforces grant isolation, revoked device 403, and rekey excluding revoked devices", async () => {
    const owner = createUser("sb-revocation");
    const hostA = addHost(owner, "host-a").id;
    const hostB = addHost(owner, "host-b").id;
    const devA = makeDevice();
    const devB = makeDevice();
    const devNoGrant = makeDevice();
    registerApprovedDevice(owner, devA, [{ type: "host", id: hostA }]);
    registerApprovedDevice(owner, devB, [{ type: "host", id: hostA }]);
    registerApprovedDevice(owner, devNoGrant, [{ type: "host", id: hostB }]);

    const bundleId = `sb:v1:${crypto.randomUUID()}`;

    // Including recipient without matching scope grant -> 403 recipient_grant_missing
    const badRecipient = buildSignedBundleBody({
      bundleId,
      scopeType: "host",
      scopeId: hostA,
      keyEpoch: 1,
      revision: 1,
      sender: devA,
      recipients: [devA, devNoGrant],
      plaintextEntries: [{ name: "K", kind: "api_key", value: "v1" }],
    });
    const badRecRes = await call("/api/secret-bundles", { method: "POST", body: badRecipient.body });
    assert.equal(badRecRes.status, 403);
    assert.equal((badRecRes.body as { code?: string }).code, "recipient_grant_missing");

    // Sender without grant for hostA -> 403 device_grant_missing
    const ungrantedSender = buildSignedBundleBody({
      bundleId,
      scopeType: "host",
      scopeId: hostA,
      keyEpoch: 1,
      revision: 1,
      sender: devNoGrant,
      recipients: [devA],
      plaintextEntries: [{ name: "K", kind: "api_key", value: "v1" }],
    });
    const ungrantedRes = await call("/api/secret-bundles", {
      method: "POST",
      body: ungrantedSender.body,
    });
    assert.equal(ungrantedRes.status, 403);
    assert.equal((ungrantedRes.body as { code?: string }).code, "device_grant_missing");

    // Create rev 1 for devA + devB
    const rev1 = buildSignedBundleBody({
      bundleId,
      scopeType: "host",
      scopeId: hostA,
      keyEpoch: 1,
      revision: 1,
      sender: devA,
      recipients: [devA, devB],
      plaintextEntries: [{ name: "K", kind: "api_key", value: "v1" }],
    });
    assert.equal((await call("/api/secret-bundles", { method: "POST", body: rev1.body })).status, 201);

    // Ungranted device cannot fetch envelope -> 403
    const ungrantedFetch = await call(`/api/secret-bundles/${bundleId}/envelope`, {
      headers: buildFetchHeaders({ bundleId, device: devNoGrant }),
    });
    assert.equal(ungrantedFetch.status, 403);
    assert.equal((ungrantedFetch.body as { code?: string }).code, "device_grant_missing");

    // Revoke devB -> devB fetch immediately returns 403 device_revoked
    const revoked = registry.revokeDevice({ deviceId: devB.bundle.deviceId, actorUserId: owner.id });
    assert.equal(revoked.ok, true);

    const revokedFetch = await call(`/api/secret-bundles/${bundleId}/envelope`, {
      headers: buildFetchHeaders({ bundleId, device: devB }),
    });
    assert.equal(revokedFetch.status, 403);
    assert.equal((revokedFetch.body as { code?: string }).code, "device_revoked");

    // Rekey attempting to include revoked devB -> 403 recipient_device_revoked
    const rekeyWithRevoked = buildSignedBundleBody({
      bundleId,
      scopeType: "host",
      scopeId: hostA,
      keyEpoch: 2,
      revision: 2,
      expectedRevision: 1,
      sender: devA,
      recipients: [devA, devB],
      plaintextEntries: [{ name: "K", kind: "api_key", value: "v2" }],
    });
    const rekeyRevokedRes = await call(`/api/secret-bundles/${bundleId}/rekey`, {
      method: "POST",
      body: rekeyWithRevoked.body,
    });
    assert.equal(rekeyRevokedRes.status, 403);
    assert.equal((rekeyRevokedRes.body as { code?: string }).code, "recipient_device_revoked");

    // Rekey with stale expectedRevision -> 409 secret_bundle_revision_conflict
    const rekeyConflict = buildSignedBundleBody({
      bundleId,
      scopeType: "host",
      scopeId: hostA,
      keyEpoch: 2,
      revision: 2,
      expectedRevision: 99,
      sender: devA,
      recipients: [devA],
      plaintextEntries: [{ name: "K", kind: "api_key", value: "v2" }],
    });
    const conflictRes = await call(`/api/secret-bundles/${bundleId}/rekey`, {
      method: "POST",
      body: rekeyConflict.body,
    });
    assert.equal(conflictRes.status, 409);
    assert.equal((conflictRes.body as { code?: string }).code, "secret_bundle_revision_conflict");
    assert.equal((conflictRes.body as { currentRevision?: number }).currentRevision, 1);

    // Rekey excluding revoked devB succeeds (revision=2, keyEpoch=2)
    const rekeyClean = buildSignedBundleBody({
      bundleId,
      scopeType: "host",
      scopeId: hostA,
      keyEpoch: 2,
      revision: 2,
      expectedRevision: 1,
      sender: devA,
      recipients: [devA],
      plaintextEntries: [{ name: "K", kind: "api_key", value: "v2-rotated" }],
    });
    const rekeyOk = await call(`/api/secret-bundles/${bundleId}/rekey`, {
      method: "POST",
      body: rekeyClean.body,
    });
    assert.equal(rekeyOk.status, 200);
    assert.equal((rekeyOk.body as { revision?: number }).revision, 2);
    assert.equal((rekeyOk.body as { keyEpoch?: number }).keyEpoch, 2);
    assert.equal((rekeyOk.body as { recipientCount?: number }).recipientCount, 1);

    // devA fetches latest (revision 2) and decrypts rotated value
    const fetchRev2 = await call(`/api/secret-bundles/${bundleId}/envelope`, {
      headers: buildFetchHeaders({ bundleId, device: devA }),
    });
    assert.equal(fetchRev2.status, 200);
    const env2 = fetchRev2.body as Record<string, unknown>;
    assert.equal(env2.revision, 2);
    assert.equal(env2.keyEpoch, 2);
    const cek2 = sbCrypto.unwrapCekForRecipient({
      recipientX25519PrivateKey: devA.x25519PrivateKey,
      recipientX25519PublicKey: devA.bundle.x25519PublicKey,
      bundleId,
      keyEpoch: 2,
      wrappedKey: env2.wrappedKey as sbCrypto.SecretBundleRecipientWrap,
    });
    const plain2 = sbCrypto.openSecretBundlePayload({
      cek: cek2,
      payloadNonce: sbCrypto.decodeCanonicalBase64Url(env2.payloadNonce, 12)!,
      ciphertext: sbCrypto.decodeCanonicalBase64Url(env2.ciphertext)!,
      payloadAuthTag: sbCrypto.decodeCanonicalBase64Url(env2.payloadAuthTag, 16)!,
      aadInput: { bundleId, scopeType: "host", scopeId: hostA, keyEpoch: 2, revision: 2 },
    });
    assert.equal(JSON.parse(plain2.toString("utf8")).entries[0].value, "v2-rotated");

    // Revoked devB cannot create a new bundle either -> 403 device_revoked
    const fromRevoked = buildSignedBundleBody({
      bundleId: `sb:v1:${crypto.randomUUID()}`,
      scopeType: "host",
      scopeId: hostA,
      keyEpoch: 1,
      revision: 1,
      sender: devB,
      recipients: [devA],
      plaintextEntries: [{ name: "K", kind: "api_key", value: "bad" }],
    });
    const fromRevokedRes = await call("/api/secret-bundles", {
      method: "POST",
      body: fromRevoked.body,
    });
    assert.equal(fromRevokedRes.status, 403);
    assert.equal((fromRevokedRes.body as { code?: string }).code, "device_revoked");
  });
});
