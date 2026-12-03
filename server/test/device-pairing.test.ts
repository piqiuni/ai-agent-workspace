import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express, { type Request } from "express";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-hub-device-pairing-"));
process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = crypto.randomBytes(32).toString("hex");

const db = await import("../src/db.js");
const auth = await import("../src/auth.js");
const pairing = await import("../src/devicePairing.js");
const transcript = await import("../src/deviceTranscript.js");
const { authRouter } = await import("../src/routes/auth.js");

type PairingScopeEntry = transcript.PairingScopeEntry;
type DevicePublicBundle = transcript.DevicePublicBundle;

interface DeviceFixture {
  bundle: DevicePublicBundle;
  privateKey: crypto.KeyObject;
}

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

function makeDevice(): DeviceFixture {
  const signing = crypto.generateKeyPairSync("ed25519");
  const encryption = crypto.generateKeyPairSync("x25519");
  const signingJwk = signing.publicKey.export({ format: "jwk" }) as { x: string };
  const encryptionJwk = encryption.publicKey.export({ format: "jwk" }) as { x: string };
  return {
    privateKey: signing.privateKey,
    bundle: {
      version: "device-public-bundle-v1",
      deviceId: `dev:v1:${crypto.randomUUID()}`,
      ed25519PublicKey: signingJwk.x,
      x25519PublicKey: encryptionJwk.x,
      signingAlgorithm: "Ed25519",
      encryptionAlgorithm: "X25519",
      keyEpoch: 1,
      createdAt: Date.now(),
    },
  };
}

function hostScope(...ids: string[]): PairingScopeEntry[] {
  return ids.map((id) => ({ type: "host", id }));
}

function signedRedeem(
  device: DeviceFixture,
  code: string,
  requestedScope: PairingScopeEntry[],
  nonce = crypto.randomBytes(24).toString("base64url"),
  issuedAt = Date.now(),
) {
  const transcriptBytes = transcript.buildPairingTranscript({
    intentCodeHash: pairing.hashPairingCode(code),
    publicBundle: device.bundle,
    scope: requestedScope,
    nonce,
    issuedAt,
  });
  const signature = crypto.sign(null, transcriptBytes, device.privateKey).toString("base64url");
  return {
    code,
    publicBundle: device.bundle,
    requestedScope,
    signature,
    nonce,
    issuedAt,
  };
}

function probeHeaders(
  device: DeviceFixture,
  requestId: string,
  nonce = crypto.randomBytes(24).toString("base64url"),
  issuedAt = Date.now(),
): Record<string, string> {
  const transcriptBytes = transcript.buildProbeTranscript({
    requestId,
    publicBundle: device.bundle,
    nonce,
    issuedAt,
  });
  return {
    "x-device-public-bundle": JSON.stringify(device.bundle),
    "x-device-signature": crypto
      .sign(null, transcriptBytes, device.privateKey)
      .toString("base64url"),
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
app.use("/api/auth", authRouter);

const server = createServer(app);
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address() as AddressInfo;
const base = `http://127.0.0.1:${address.port}`;

interface CallInit {
  method?: string;
  body?: unknown;
  cookie?: string;
  headers?: Record<string, string>;
}

async function call(pathname: string, init: CallInit = {}) {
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
    /* keep text */
  }
  return {
    status: response.status,
    body,
    text,
    setCookies: response.headers.getSetCookie?.() ?? [],
  };
}

test("device pairing D0", async (t) => {
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      db.db.close();
    } catch {
      /* database may already be closed */
    }
    try {
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
    } catch {
      /* Windows can keep the sqlite handle briefly */
    }
  });

  await t.test("intents persist, keep only a hash, and return the code once", async () => {
    const user = createUser("pairing-intent");
    const cookie = sessionCookie(user);

    const missingScope = await call("/api/auth/device-pairing", { method: "POST", cookie });
    assert.equal(missingScope.status, 400);
    assert.equal(
      (missingScope.body as { code?: string }).code,
      "pairing_scope_invalid",
    );

    for (const requestedScope of [
      [],
      [{ type: "global", id: "all" }],
      [{ type: "host", id: "*" }],
      [{ type: "host", id: "secret_bundle" }],
    ]) {
      const rejected = await call("/api/auth/device-pairing", {
        method: "POST",
        cookie,
        body: { requestedScope },
      });
      assert.equal(rejected.status, 400);
    }

    const scope = [
      { type: "host", id: "host-b" },
      { type: "profile", id: "profile-a" },
      { type: "host", id: "host-a" },
    ];
    const created = await call("/api/auth/device-pairing", {
      method: "POST",
      cookie,
      body: { requestedScope: scope },
    });
    assert.equal(created.status, 201);
    assert.equal(created.setCookies.length, 0);
    const descriptor = created.body as pairing.DevicePairingDescriptor;
    assert.equal(descriptor.state, "pending_confirmation");
    const code = descriptor.pending?.code ?? "";
    assert.equal(code.length, 24);
    assert.equal(descriptor.pending?.ttlSeconds, 600);
    assert.deepEqual(descriptor.pending?.requestedScope, [
      { type: "host", id: "host-a" },
      { type: "host", id: "host-b" },
      { type: "profile", id: "profile-a" },
    ]);

    const preflight = await call("/api/auth/device-pairing", { cookie });
    assert.equal(preflight.status, 200);
    const preflightBody = preflight.body as pairing.DevicePairingDescriptor;
    assert.equal(preflightBody.state, "pending_confirmation");
    assert.equal(preflightBody.pending?.code, "");
    assert.equal(preflightBody.pending?.expiresAt, descriptor.pending?.expiresAt);
    assert.equal(preflight.text.includes(code), false);

    const conflict = await call("/api/auth/device-pairing", {
      method: "POST",
      cookie,
      body: { requestedScope: scope },
    });
    assert.equal(conflict.status, 409);
    assert.equal(
      (conflict.body as { code?: string }).code,
      "pairing_intent_active",
    );

    const rows = db.db
      .prepare("SELECT * FROM pairing_intents WHERE user_id = ?")
      .all(user.id) as Record<string, unknown>[];
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.status, "pending");
    assert.equal(rows[0]?.code_hash, pairing.hashPairingCode(code));
    assert.equal(JSON.stringify(rows).includes(code), false);

    // Another owner is not blocked by this intent and cannot see its code.
    const other = createUser("pairing-other");
    const otherCreate = await call("/api/auth/device-pairing", {
      method: "POST",
      cookie: sessionCookie(other),
      body: { requestedScope: hostScope("host-other") },
    });
    assert.equal(otherCreate.status, 201);
    const otherPreflight = await call("/api/auth/device-pairing", {
      cookie: sessionCookie(other),
    });
    assert.equal(
      (otherPreflight.body as pairing.DevicePairingDescriptor).pending?.code,
      "",
    );
  });

  await t.test("signed redeem creates only a pending request", async () => {
    const user = createUser("pairing-redeem");
    const cookie = sessionCookie(user);
    const intentScope = [...hostScope("host-a"), { type: "profile", id: "profile-a" }];
    const created = await call("/api/auth/device-pairing", {
      method: "POST",
      cookie,
      body: { requestedScope: intentScope },
    });
    assert.equal(created.status, 201);
    const code = (created.body as pairing.DevicePairingDescriptor).pending?.code ?? "";

    const device = makeDevice();
    const body = signedRedeem(device, code, hostScope("host-a"));
    const redeemed = await call("/api/auth/device-pairing/redeem", {
      method: "POST",
      body,
    });
    assert.equal(redeemed.status, 201);
    assert.equal(redeemed.setCookies.length, 0);
    assert.equal(redeemed.text.includes(code), false);
    const result = redeemed.body as {
      requestId: string;
      keyFingerprint: string;
      status: string;
      pending: boolean;
    };
    assert.match(result.requestId, /^[0-9a-f-]{36}$/);
    assert.equal(result.keyFingerprint, transcript.deviceKeyFingerprint(device.bundle));
    assert.equal(result.status, "pending_owner_confirmation");
    assert.equal(result.pending, true);

    const anonymousMe = await call("/api/auth/me");
    assert.equal(anonymousMe.status, 401);

    const requestRows = db.db
      .prepare("SELECT * FROM pairing_requests WHERE user_id = ?")
      .all(user.id) as Record<string, unknown>[];
    assert.equal(requestRows.length, 1);
    assert.equal(requestRows[0]?.status, "pending_owner_confirmation");
    assert.equal(
      requestRows[0]?.public_bundle_json,
      transcript.canonicalPublicBundleJson(device.bundle),
    );
    assert.equal(requestRows[0]?.nonce, body.nonce);
    assert.equal(requestRows[0]?.signature, body.signature);

    const intentRows = db.db
      .prepare("SELECT * FROM pairing_intents WHERE user_id = ?")
      .all(user.id) as Record<string, unknown>[];
    assert.equal(intentRows.length, 1);
    assert.equal(intentRows[0]?.status, "redeemed");
    assert.ok(Number(intentRows[0]?.redeemed_at) > 0);

    for (const table of ["devices", "device_keys", "device_grants", "device_audit"]) {
      const count = db.db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as {
        count: number;
      };
      assert.equal(Number(count.count), 0);
    }

    const replay = await call("/api/auth/device-pairing/redeem", {
      method: "POST",
      body,
    });
    assert.equal(replay.status, 409);
    assert.equal((replay.body as { code?: string }).code, "pairing_intent_consumed");

    const after = await call("/api/auth/device-pairing", { cookie });
    assert.equal((after.body as pairing.DevicePairingDescriptor).state, "blocked");
  });

  await t.test("redeem rejects tampering and duplicate nonces", async () => {
    const user = createUser("pairing-tamper");
    const cookie = sessionCookie(user);
    const created = await call("/api/auth/device-pairing", {
      method: "POST",
      cookie,
      body: { requestedScope: hostScope("host-a") },
    });
    const code = (created.body as pairing.DevicePairingDescriptor).pending?.code ?? "";
    const device = makeDevice();

    const valid = signedRedeem(device, code, hostScope("host-a"));
    const tamperedSignature = {
      ...valid,
      signature: `${valid.signature[0] === "A" ? "B" : "A"}${valid.signature.slice(1)}`,
    };
    const badSignature = await call("/api/auth/device-pairing/redeem", {
      method: "POST",
      body: tamperedSignature,
    });
    assert.equal(badSignature.status, 403);
    assert.equal((badSignature.body as { code?: string }).code, "pairing_signature_invalid");

    const wrongCode = "not-a-real-pairing-code-value";
    const wrongCodeResult = await call("/api/auth/device-pairing/redeem", {
      method: "POST",
      body: signedRedeem(device, wrongCode, hostScope("host-a")),
    });
    assert.equal(wrongCodeResult.status, 403);
    assert.equal((wrongCodeResult.body as { code?: string }).code, "pairing_code_rejected");

    const outsideScope = await call("/api/auth/device-pairing/redeem", {
      method: "POST",
      body: signedRedeem(device, code, hostScope("host-z")),
    });
    assert.equal(outsideScope.status, 403);
    assert.equal(
      (outsideScope.body as { code?: string }).code,
      "pairing_scope_not_permitted",
    );

    const malformedScope = await call("/api/auth/device-pairing/redeem", {
      method: "POST",
      body: {
        ...signedRedeem(device, code, hostScope("host-a")),
        requestedScope: [{ type: "global", id: "all" }],
      },
    });
    assert.equal(malformedScope.status, 400);
    assert.equal((malformedScope.body as { code?: string }).code, "pairing_scope_invalid");

    const malformedBundle = await call("/api/auth/device-pairing/redeem", {
      method: "POST",
      body: {
        ...signedRedeem(device, code, hostScope("host-a")),
        publicBundle: { ...device.bundle, version: "device-public-bundle-v2" },
      },
    });
    assert.equal(malformedBundle.status, 400);
    assert.equal(
      (malformedBundle.body as { code?: string }).code,
      "device_public_bundle_invalid",
    );

    const skewedClock = await call("/api/auth/device-pairing/redeem", {
      method: "POST",
      body: signedRedeem(device, code, hostScope("host-a"), undefined, Date.now() - 660_000),
    });
    assert.equal(skewedClock.status, 400);
    assert.equal(
      (skewedClock.body as { code?: string }).code,
      "pairing_issued_at_out_of_window",
    );

    // Consume one intent, then reuse only its nonce with a new code.
    const firstNonce = crypto.randomBytes(24).toString("base64url");
    const first = await call("/api/auth/device-pairing/redeem", {
      method: "POST",
      body: signedRedeem(device, code, hostScope("host-a"), firstNonce),
    });
    assert.equal(first.status, 201);

    const nextIntent = await call("/api/auth/device-pairing", {
      method: "POST",
      cookie,
      body: { requestedScope: hostScope("host-a") },
    });
    assert.equal(nextIntent.status, 201);
    const nextCode = (nextIntent.body as pairing.DevicePairingDescriptor).pending?.code ?? "";
    const duplicate = await call("/api/auth/device-pairing/redeem", {
      method: "POST",
      body: signedRedeem(device, nextCode, hostScope("host-a"), firstNonce),
    });
    assert.equal(duplicate.status, 409);
    assert.equal((duplicate.body as { code?: string }).code, "pairing_replay");
    const count = db.db
      .prepare("SELECT COUNT(*) AS count FROM pairing_requests WHERE user_id = ?")
      .get(user.id) as { count: number };
    assert.equal(Number(count.count), 1);
  });

  await t.test("expired intents cannot be redeemed or revived", async () => {
    const user = createUser("pairing-expired");
    const cookie = sessionCookie(user);
    const created = await call("/api/auth/device-pairing", {
      method: "POST",
      cookie,
      body: { requestedScope: hostScope("host-a") },
    });
    const descriptor = created.body as pairing.DevicePairingDescriptor;
    const code = descriptor.pending?.code ?? "";
    const intentId = descriptor.pending?.intentId ?? "";
    db.db
      .prepare("UPDATE pairing_intents SET expires_at = ? WHERE id = ?")
      .run(Date.now() - 1_000, intentId);

    const device = makeDevice();
    const expired = await call("/api/auth/device-pairing/redeem", {
      method: "POST",
      body: signedRedeem(device, code, hostScope("host-a")),
    });
    assert.equal(expired.status, 409);
    assert.equal((expired.body as { code?: string }).code, "pairing_intent_expired");

    const row = db.db
      .prepare("SELECT status, burned_at FROM pairing_intents WHERE id = ?")
      .get(intentId) as { status: string; burned_at: number | null };
    assert.equal(row.status, "expired");
    assert.ok(Number(row.burned_at) > 0);

    const again = await call("/api/auth/device-pairing/redeem", {
      method: "POST",
      body: signedRedeem(device, code, hostScope("host-a")),
    });
    assert.equal(again.status, 409);

    const replacement = await call("/api/auth/device-pairing", {
      method: "POST",
      cookie,
      body: { requestedScope: hostScope("host-a") },
    });
    assert.equal(replacement.status, 201);
  });

  await t.test("signed probe returns status without cookies or secrets", async () => {
    const user = createUser("pairing-probe");
    const cookie = sessionCookie(user);
    const created = await call("/api/auth/device-pairing", {
      method: "POST",
      cookie,
      body: { requestedScope: hostScope("host-probe") },
    });
    const code = (created.body as pairing.DevicePairingDescriptor).pending?.code ?? "";
    const device = makeDevice();
    const redeemed = await call("/api/auth/device-pairing/redeem", {
      method: "POST",
      body: signedRedeem(device, code, hostScope("host-probe")),
    });
    assert.equal(redeemed.status, 201);
    const requestId = (redeemed.body as { requestId: string }).requestId;

    const probed = await call(`/api/auth/device-pairing/request/${requestId}`, {
      headers: probeHeaders(device, requestId),
    });
    assert.equal(probed.status, 200);
    assert.equal(probed.setCookies.length, 0);
    assert.deepEqual(probed.body, {
      requestId,
      status: "pending_owner_confirmation",
    });

    const anonymous = await call(`/api/auth/device-pairing/request/${requestId}`);
    assert.equal(anonymous.status, 400);
    assert.equal(
      (anonymous.body as { code?: string }).code,
      "device_public_bundle_invalid",
    );

    const headers = probeHeaders(device, requestId);
    const badHeaders = {
      ...headers,
      "x-device-signature": `${headers["x-device-signature"]?.[0] === "A" ? "B" : "A"}${headers["x-device-signature"]?.slice(1)}`,
    };
    const badSignature = await call(`/api/auth/device-pairing/request/${requestId}`, {
      headers: badHeaders,
    });
    assert.equal(badSignature.status, 403);
    assert.equal((badSignature.body as { code?: string }).code, "pairing_signature_invalid");

    const otherDevice = makeDevice();
    const mismatch = await call(`/api/auth/device-pairing/request/${requestId}`, {
      headers: probeHeaders(otherDevice, requestId),
    });
    assert.equal(mismatch.status, 403);
    assert.equal((mismatch.body as { code?: string }).code, "pairing_bundle_mismatch");

    db.db
      .prepare(
        "UPDATE pairing_intents SET expires_at = ? WHERE user_id = ? AND status = 'redeemed'",
      )
      .run(Date.now() - 1_000, user.id);
    const expired = await call(`/api/auth/device-pairing/request/${requestId}`, {
      headers: probeHeaders(device, requestId),
    });
    assert.equal(expired.status, 200);
    assert.deepEqual(expired.body, { requestId, status: "expired" });
  });
});
