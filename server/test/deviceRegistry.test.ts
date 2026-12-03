import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express, { type Request, type Response } from "express";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-hub-device-registry-"));
process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = crypto.randomBytes(32).toString("hex");

const db = await import("../src/db.js");
const auth = await import("../src/auth.js");
const pairing = await import("../src/devicePairing.js");
const transcript = await import("../src/deviceTranscript.js");
const csrf = await import("../src/csrf.js");
const env = await import("../src/env.js");
const { authRouter } = await import("../src/routes/auth.js");

// Most cases exercise loopback behavior; the CSRF case raises the mode.
env.env.host = "127.0.0.1";
env.env.remoteSecurityMode = "loopback-dev";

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

function addHost(user: db.User, id: string): db.HostRow {
  return db.insertHost(user.id, `${id}-${crypto.randomBytes(4).toString("hex")}`, {
    name: id,
    kind: "local",
    providers: ["codex"],
  });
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
  return {
    code,
    publicBundle: device.bundle,
    requestedScope,
    signature: crypto.sign(null, transcriptBytes, device.privateKey).toString("base64url"),
    nonce,
    issuedAt,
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
app.use((_error: unknown, _req: Request, res: Response) => {
  res.status(500).json({ error: "internal error", code: "internal_error" });
});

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

interface PendingFixture {
  device: DeviceFixture;
  code: string;
  requestId: string;
  keyFingerprint: string;
  redeem: ReturnType<typeof signedRedeem>;
}

async function createPending(
  cookie: string,
  intentScope: PairingScopeEntry[],
  requestScope: PairingScopeEntry[] = intentScope,
): Promise<PendingFixture> {
  const created = await call("/api/auth/device-pairing", {
    method: "POST",
    cookie,
    body: { requestedScope: intentScope },
  });
  assert.equal(created.status, 201);
  const code =
    (created.body as pairing.DevicePairingDescriptor).pending?.code ?? "";
  const device = makeDevice();
  const redeem = signedRedeem(device, code, requestScope);
  const redeemed = await call("/api/auth/device-pairing/redeem", {
    method: "POST",
    body: redeem,
  });
  assert.equal(redeemed.status, 201);
  assert.equal(redeemed.setCookies.length, 0);
  const result = redeemed.body as { requestId: string; keyFingerprint: string };
  return {
    device,
    code,
    requestId: result.requestId,
    keyFingerprint: result.keyFingerprint,
    redeem,
  };
}

async function approve(cookie: string, requestId: string, scope: PairingScopeEntry[]) {
  return call(`/api/auth/device-pairing/requests/${requestId}/approve`, {
    method: "POST",
    cookie,
    body: { approvedScope: scope },
  });
}

function counts(): Record<string, number> {
  const names = ["devices", "device_keys", "device_grants", "device_audit"];
  return Object.fromEntries(
    names.map((name) => {
      const row = db.db.prepare(`SELECT COUNT(*) AS count FROM ${name}`).get() as {
        count: number;
      };
      return [name, Number(row.count)];
    }),
  );
}

test("device registry D1", async (t) => {
  t.after(async () => {
    env.env.host = "127.0.0.1";
    env.env.remoteSecurityMode = "loopback-dev";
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

  await t.test("approve writes device, key, grants, and audit together", async () => {
    const user = createUser("registry-approve");
    const cookie = sessionCookie(user);
    const hostA = addHost(user, "host-a").id;
    const hostB = addHost(user, "host-b").id;
    const pending = await createPending(cookie, hostScope(hostA, hostB));

    const approved = await approve(cookie, pending.requestId, hostScope(hostA));
    assert.equal(approved.status, 200);
    assert.equal(approved.setCookies.length, 0);
    const body = approved.body as {
      requestId: string;
      status: string;
      deviceId: string;
      keyFingerprint: string;
      approvedScope: PairingScopeEntry[];
      decidedAt: number;
    };
    assert.equal(body.requestId, pending.requestId);
    assert.equal(body.status, "approved");
    assert.equal(body.deviceId, pending.device.bundle.deviceId);
    assert.equal(body.keyFingerprint, pending.keyFingerprint);
    assert.deepEqual(body.approvedScope, hostScope(hostA));
    assert.ok(body.decidedAt > 0);

    assert.deepEqual(counts(), { devices: 1, device_keys: 1, device_grants: 1, device_audit: 1 });
    const request = db.db
      .prepare("SELECT status, decided_at FROM pairing_requests WHERE id = ?")
      .get(pending.requestId) as { status: string; decided_at: number };
    assert.equal(request.status, "approved");
    assert.ok(Number(request.decided_at) > 0);
    const intent = db.db
      .prepare(
        "SELECT status, burned_at FROM pairing_intents WHERE user_id = ? ORDER BY issued_at DESC LIMIT 1",
      )
      .get(user.id) as { status: string; burned_at: number };
    assert.equal(intent.status, "burned");
    assert.ok(Number(intent.burned_at) > 0);

    const listed = await call("/api/auth/devices", { cookie });
    assert.equal(listed.status, 200);
    const list = listed.body as {
      devices: Array<{
        id: string;
        keyFingerprint: string;
        status: string;
        grants: Array<{ scopeType: string; scopeId: string }>;
      }>;
      audit: Array<{ action: string; scope: PairingScopeEntry[] }>;
      auditLimit: number;
    };
    assert.equal(list.devices.length, 1);
    assert.equal(list.devices[0]?.id, pending.device.bundle.deviceId);
    assert.equal(list.devices[0]?.status, "active");
    assert.deepEqual(list.devices[0]?.grants.map((grant) => grant.scopeId), [hostA]);
    assert.equal(list.audit.length, 1);
    assert.equal(list.audit[0]?.action, "approve");
    assert.deepEqual(list.audit[0]?.scope, hostScope(hostA));
    assert.equal(list.auditLimit, 100);
    assert.equal(listed.text.includes("publicKey"), false);
    assert.equal(listed.text.includes("signature"), false);

    const pendingList = await call("/api/auth/device-pairing/requests", { cookie });
    assert.equal(pendingList.status, 200);
    assert.deepEqual((pendingList.body as { requests: unknown[] }).requests, []);
  });

  await t.test("approve rejects expansion, foreign scope, and missing objects", async () => {
    const owner = createUser("registry-owner");
    const other = createUser("registry-other");
    const cookie = sessionCookie(owner);
    const hostA = addHost(owner, "host-a").id;
    const foreignHost = addHost(other, "host-foreign").id;
    const pending = await createPending(cookie, hostScope(hostA, foreignHost));
    const baseline = counts();

    const expanded = await approve(
      cookie,
      pending.requestId,
      hostScope(hostA, "host-not-requested"),
    );
    assert.equal(expanded.status, 403);
    assert.equal((expanded.body as { code?: string }).code, "pairing_scope_not_subset");
    assert.deepEqual(counts(), baseline);

    const foreignObject = await approve(cookie, pending.requestId, hostScope(foreignHost));
    assert.equal(foreignObject.status, 409);
    assert.equal((foreignObject.body as { code?: string }).code, "device_scope_object_missing");
    assert.deepEqual(counts(), baseline);

    const foreignOwner = await approve(
      sessionCookie(other),
      pending.requestId,
      hostScope(hostA),
    );
    assert.equal(foreignOwner.status, 403);
    assert.equal((foreignOwner.body as { code?: string }).code, "pairing_request_forbidden");
    assert.deepEqual(counts(), baseline);

    const request = db.db
      .prepare("SELECT status FROM pairing_requests WHERE id = ?")
      .get(pending.requestId) as { status: string };
    assert.equal(request.status, "pending_owner_confirmation");

    const missing = await createPending(cookie, [
      { type: "host", id: "host-missing" },
    ]);
    const missingObject = await approve(
      cookie,
      missing.requestId,
      hostScope("host-missing"),
    );
    assert.equal(missingObject.status, 409);
    assert.equal((missingObject.body as { code?: string }).code, "device_scope_object_missing");
    assert.deepEqual(counts(), baseline);
  });

  await t.test("approve rolls back every row when a grant insert fails", async () => {
    const user = createUser("registry-atomic");
    const cookie = sessionCookie(user);
    const hostA = addHost(user, "host-a").id;
    const pending = await createPending(cookie, hostScope(hostA));
    const baseline = counts();
    db.db.exec(
      `CREATE TRIGGER registry_fail_grant BEFORE INSERT ON device_grants
       BEGIN SELECT RAISE(ABORT, 'forced grant failure'); END`,
    );
    try {
      const failed = await approve(cookie, pending.requestId, hostScope(hostA));
      assert.equal(failed.status, 500);
    } finally {
      db.db.exec("DROP TRIGGER registry_fail_grant");
    }
    assert.deepEqual(counts(), baseline);
    const request = db.db
      .prepare("SELECT status FROM pairing_requests WHERE id = ?")
      .get(pending.requestId) as { status: string };
    assert.equal(request.status, "pending_owner_confirmation");
  });

  await t.test("expired requests never create devices and are not revivable", async () => {
    const user = createUser("registry-expired");
    const cookie = sessionCookie(user);
    const hostA = addHost(user, "host-a").id;
    const pending = await createPending(cookie, hostScope(hostA));
    const baseline = counts();
    db.db
      .prepare("UPDATE pairing_intents SET expires_at = ? WHERE user_id = ? AND status = 'redeemed'")
      .run(Date.now() - 1_000, user.id);

    const expired = await approve(cookie, pending.requestId, hostScope(hostA));
    assert.equal(expired.status, 409);
    assert.equal((expired.body as { code?: string }).code, "pairing_request_expired");
    assert.deepEqual(counts(), baseline);
    const request = db.db
      .prepare("SELECT status FROM pairing_requests WHERE id = ?")
      .get(pending.requestId) as { status: string };
    assert.equal(request.status, "expired");
    const intent = db.db
      .prepare("SELECT status, burned_at FROM pairing_intents WHERE user_id = ? ORDER BY issued_at DESC LIMIT 1")
      .get(user.id) as { status: string; burned_at: number };
    assert.equal(intent.status, "expired");
    assert.ok(Number(intent.burned_at) > 0);

    const again = await approve(cookie, pending.requestId, hostScope(hostA));
    assert.equal(again.status, 409);
    assert.equal((again.body as { code?: string }).code, "pairing_request_not_pending");
  });

  await t.test("deny burns the intent and audits without creating a device", async () => {
    const user = createUser("registry-deny");
    const cookie = sessionCookie(user);
    const hostA = addHost(user, "host-a").id;
    const pending = await createPending(cookie, hostScope(hostA));
    const baseline = counts();

    const denied = await call(
      `/api/auth/device-pairing/requests/${pending.requestId}/deny`,
      { method: "POST", cookie },
    );
    assert.equal(denied.status, 200);
    assert.equal((denied.body as { status: string }).status, "denied");
    assert.deepEqual(counts(), {
      devices: baseline.devices,
      device_keys: baseline.device_keys,
      device_grants: baseline.device_grants,
      device_audit: baseline.device_audit + 1,
    });
    const audit = db.db
      .prepare("SELECT * FROM device_audit WHERE request_id = ?")
      .get(pending.requestId) as Record<string, unknown>;
    assert.equal(audit.action, "deny");
    assert.equal(audit.result, "denied");
    assert.equal(audit.device_id, pending.device.bundle.deviceId);
    assert.equal(String(audit.scope_json).includes(pending.code), false);
    assert.equal(String(audit.scope_json).includes(pending.redeem.signature), false);

    const repeat = await call(
      `/api/auth/device-pairing/requests/${pending.requestId}/deny`,
      { method: "POST", cookie },
    );
    assert.equal(repeat.status, 409);
    assert.equal((repeat.body as { code?: string }).code, "pairing_request_not_pending");
  });

  await t.test("revoke is idempotent, closes every grant, and appends once", async () => {
    const user = createUser("registry-revoke");
    const cookie = sessionCookie(user);
    const hostA = addHost(user, "host-a").id;
    const hostB = addHost(user, "host-b").id;
    const pending = await createPending(cookie, hostScope(hostA, hostB));
    assert.equal(
      (await approve(cookie, pending.requestId, hostScope(hostA, hostB))).status,
      200,
    );

    const first = await call(
      `/api/auth/devices/${pending.device.bundle.deviceId}/revoke`,
      { method: "POST", cookie },
    );
    assert.equal(first.status, 200);
    const firstBody = first.body as {
      deviceId: string;
      status: string;
      revokedAt: number;
      grantsRevoked: number;
    };
    assert.equal(firstBody.status, "revoked");
    assert.equal(firstBody.grantsRevoked, 2);

    const second = await call(
      `/api/auth/devices/${pending.device.bundle.deviceId}/revoke`,
      { method: "POST", cookie },
    );
    assert.equal(second.status, 200);
    assert.deepEqual(second.body, first.body);

    const device = db.db
      .prepare("SELECT status, revoked_at FROM devices WHERE id = ?")
      .get(pending.device.bundle.deviceId) as { status: string; revoked_at: number };
    assert.equal(device.status, "revoked");
    assert.equal(Number(device.revoked_at), firstBody.revokedAt);
    const grants = db.db
      .prepare("SELECT revoked_at FROM device_grants WHERE device_id = ?")
      .all(pending.device.bundle.deviceId) as Array<{ revoked_at: number | null }>;
    assert.equal(grants.length, 2);
    assert.ok(grants.every((grant) => Number(grant.revoked_at) === firstBody.revokedAt));
    const key = db.db
      .prepare("SELECT COUNT(*) AS count FROM device_keys WHERE device_id = ?")
      .get(pending.device.bundle.deviceId) as { count: number };
    assert.equal(Number(key.count), 1);
    const audits = db.db
      .prepare("SELECT action FROM device_audit WHERE device_id = ? ORDER BY at")
      .all(pending.device.bundle.deviceId) as Array<{ action: string }>;
    assert.deepEqual(audits.map((entry) => entry.action), ["approve", "revoke"]);

    const listed = await call("/api/auth/devices", { cookie });
    const list = listed.body as {
      devices: Array<{ status: string; revokedAt: number; grants: Array<{ revokedAt: number }> }>;
    };
    assert.equal(list.devices[0]?.status, "revoked");
    assert.equal(list.devices[0]?.revokedAt, firstBody.revokedAt);
    assert.ok(list.devices[0]?.grants.every((grant) => grant.revokedAt === firstBody.revokedAt));
  });

  await t.test("device and audit lists are owner-isolated and redacted", async () => {
    const owner = createUser("registry-list-owner");
    const other = createUser("registry-list-other");
    const hostA = addHost(owner, "host-a").id;
    const pending = await createPending(sessionCookie(owner), hostScope(hostA));
    assert.equal((await approve(sessionCookie(owner), pending.requestId, hostScope(hostA))).status, 200);

    const ownerList = await call("/api/auth/devices", { cookie: sessionCookie(owner) });
    assert.equal(ownerList.status, 200);
    const ownerBody = ownerList.body as {
      devices: Array<{ grants: Array<{ scopeId: string }> }>;
      audit: Array<{ action: string }>;
    };
    assert.equal(ownerBody.devices.length, 1);
    assert.equal(ownerBody.devices[0]?.grants[0]?.scopeId, hostA);
    assert.equal(ownerBody.audit.length, 1);

    const otherList = await call("/api/auth/devices", { cookie: sessionCookie(other) });
    assert.equal(otherList.status, 200);
    assert.deepEqual(otherList.body, { devices: [], audit: [], auditLimit: 100 });

    for (const secret of [
      pending.code,
      pending.redeem.signature,
      pending.redeem.nonce,
      "public_bundle",
      "secret_bundle",
      "privateKey",
    ]) {
      assert.equal(ownerList.text.includes(secret), false);
    }
  });

  await t.test("remote-secure CSRF is required for owner writes", async () => {
    const user = createUser("registry-csrf");
    const cookie = sessionCookie(user);
    const hostA = addHost(user, "host-a").id;
    const pending = await createPending(cookie, hostScope(hostA));
    env.env.host = "192.0.2.10";
    try {
      const missing = await approve(cookie, pending.requestId, hostScope(hostA));
      assert.equal(missing.status, 403);
      assert.equal((missing.body as { code?: string }).code, "csrf_token_invalid");

      const token = csrf.createCsrfToken();
      const crossOrigin = await call(
        `/api/auth/device-pairing/requests/${pending.requestId}/approve`,
        {
          method: "POST",
          cookie: `${cookie}; ch_csrf=${token}`,
          headers: { "x-csrf-token": token, origin: "https://evil.example" },
          body: { approvedScope: hostScope(hostA) },
        },
      );
      assert.equal(crossOrigin.status, 403);
      assert.equal((crossOrigin.body as { code?: string }).code, "csrf_origin_rejected");

      const accepted = await call(
        `/api/auth/device-pairing/requests/${pending.requestId}/approve`,
        {
          method: "POST",
          cookie: `${cookie}; ch_csrf=${token}`,
          headers: { "x-csrf-token": token, origin: base },
          body: { approvedScope: hostScope(hostA) },
        },
      );
      assert.equal(accepted.status, 200);
    } finally {
      env.env.host = "127.0.0.1";
    }
  });

  await t.test("provider grants succeed while absent profile objects fail closed", async () => {
    const user = createUser("registry-provider");
    const cookie = sessionCookie(user);
    const baseline = counts();
    const provider = await createPending(cookie, [{ type: "provider", id: "codex" }]);
    const providerApproved = await approve(
      cookie,
      provider.requestId,
      [{ type: "provider", id: "codex" }],
    );
    assert.equal(providerApproved.status, 200);
    assert.deepEqual(counts(), {
      devices: baseline.devices + 1,
      device_keys: baseline.device_keys + 1,
      device_grants: baseline.device_grants + 1,
      device_audit: baseline.device_audit + 1,
    });

    const profileId = `profile:v1:${crypto.randomUUID()}`;
    const profile = await createPending(cookie, [{ type: "profile", id: profileId }]);
    const profileApproved = await approve(
      cookie,
      profile.requestId,
      [{ type: "profile", id: profileId }],
    );
    assert.equal(profileApproved.status, 409);
    assert.equal((profileApproved.body as { code?: string }).code, "device_scope_object_missing");
  });

  await t.test("redeem creates no session and D1 reads require an owner session", async () => {
    const anonymousRequests = await call("/api/auth/device-pairing/requests");
    assert.equal(anonymousRequests.status, 401);
    const anonymousDevices = await call("/api/auth/devices");
    assert.equal(anonymousDevices.status, 401);

    const user = createUser("registry-session");
    const cookie = sessionCookie(user);
    const hostA = addHost(user, "host-a").id;
    const pending = await createPending(cookie, hostScope(hostA));
    const me = await call("/api/auth/me");
    assert.equal(me.status, 401);
    const requests = await call("/api/auth/device-pairing/requests", { cookie });
    assert.equal(requests.status, 200);
    const view = (requests.body as { requests: Array<Record<string, unknown>> }).requests[0];
    assert.equal(view?.id, pending.requestId);
    assert.equal(view?.keyFingerprint, pending.keyFingerprint);
    assert.equal(view?.deviceId, pending.device.bundle.deviceId);
    assert.equal(requests.text.includes(pending.code), false);
    assert.equal(requests.text.includes(pending.redeem.signature), false);
  });
});
