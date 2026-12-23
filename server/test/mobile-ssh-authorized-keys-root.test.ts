import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import express, { type Request, type Response } from "express";

import { createGatewaySshAuthorizedKeyUploader } from "../../mobile/src/transport/ssh/authorizedKeyProvisioning.js";
import { formatSshAuthorizedKeysLine } from "../../mobile/src/transport/ssh/routeCredentials.js";
import { deviceKeyFingerprint } from "../src/deviceTranscript.js";
import { createProductionMobileGatewayRuntime } from "../src/mobile/gateway/startup.js";
import { mobileGrantSetDigest } from "../src/mobile/identity/capabilities.js";
import { mobilePairingBootstrapDigest } from "../src/mobile/identity/pairingProbe.js";
import { buildMobilePairingTranscript } from "../src/mobile/identity/transcript.js";
import type { MobileGrant, MobileRoute } from "../src/mobile/identity/types.js";
import { hashMobilePairingCode } from "../src/mobile/identity/validation.js";
import {
  attachSshDirectIngress,
  attachSshDirectRuntimePolicy,
  sshAuthorizedKeyProofTranscript,
  startSshDirectProtocolIngress,
  type SshAuthorizedKeyProvisioner,
} from "../src/mobile/ssh/index.js";
import { createSshAuthorizedKeyRouter } from "../src/mobile/ssh/authorizedKeysRouter.js";
import { ephemeralPort, listenOnEphemeralPort } from "./ephemeral-port.js";
import {
  deviceFixture,
  makeSshPolicy,
  openSshKeyFingerprints,
  PseudoNoiseClient,
  pseudoNoiseEngine,
  sshPublicKeyFixture,
} from "./mobile-ssh-provisioning-test-helpers.js";

const NOW = 1_800_000_000_000;
const OWNER = "64b000000000000000000001";
const REQUEST_ID = "mpr:v1:77777777-7777-4777-8777-777777777777";
const MASTER = Buffer.alloc(32, 7);
const SSH_ROUTE_HANDLE_1 = "sshroute:v1:11111111-1111-4111-8111-111111111111";
const SSH_ROUTE_HANDLE_2 = "sshroute:v1:22222222-2222-4222-8222-222222222222";
const SSH_KEY_HANDLE_1 = "sshkey:v1:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SSH_KEY_HANDLE_2 = "sshkey:v1:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function binding(
  runtime: ReturnType<typeof createProductionMobileGatewayRuntime>,
  device: Awaited<ReturnType<typeof deviceFixture>>,
  capabilityDigest: string,
  bootstrapDigest: string,
  route: MobileRoute,
) {
  return {
    protocol: "Noise_IK_25519_ChaChaPoly_BLAKE2s" as const,
    protocolVersion: 1 as const,
    gatewayId: runtime.gateway.gatewayId,
    deviceId: device.bundle.deviceId,
    gatewayKeyEpoch: runtime.gateway.keyEpoch,
    deviceKeyEpoch: device.bundle.keyEpoch,
    capabilitySetDigest: Uint8Array.from(Buffer.from(capabilityDigest, "hex")),
    route,
    bootstrapDigest: Uint8Array.from(Buffer.from(bootstrapDigest, "hex")),
    connectionNonce: crypto.randomBytes(32),
  };
}

function ownerMiddleware(req: Request, res: Response, next: () => void): void {
  if (req.header("x-test-owner") !== OWNER) {
    res.status(401).json({ ok: false, code: "unauthenticated" });
    return;
  }
  (req as Request & { user?: { id: string } }).user = { id: OWNER };
  next();
}

function csrfMiddleware(req: Request, res: Response, next: () => void): void {
  if (req.header("x-test-csrf") !== "valid") {
    res.status(403).json({ ok: false, code: "csrf_rejected" });
    return;
  }
  next();
}

test("production SSH provisioning root drives empty key -> enroll -> approve -> open -> rotate/revoke", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "sovrel-ssh-root-"));
  const authorizedKeys = path.join(directory, "authorized_keys");
  writeFileSync(authorizedKeys, "", "utf8");
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON");

  const app = express();
  app.use(express.json({ limit: "64kb" }));
  const http = await listenOnEphemeralPort(() => createServer(app));
  const mobilePort = await ephemeralPort();
  assert.notEqual(mobilePort, http.port);
  const route: Extract<MobileRoute, { readonly kind: "ssh" }> = {
    kind: "ssh",
    host: "win-gw.example.test",
    port: 22222,
    username: "sovrel-mobile-test",
    hostKeyFingerprint: `SHA256:${"A".repeat(43)}`,
    mobileProtocolPort: mobilePort,
  };
  const policy = makeSshPolicy(route, http.port, NOW);
  const runtime = createProductionMobileGatewayRuntime({
    database,
    masterSecret: MASTER,
    gatewayVersion: "0.1.73-ssh-root-test",
    enabled: true,
    now: () => NOW,
    noiseEngine: pseudoNoiseEngine,
    gatewayHttpPort: http.port,
    sshMobileProtocolPort: mobilePort,
    sshAuthorizedKeyProvisioning: {
      authorizedKeysPath: authorizedKeys,
      policy,
      gatewayHttpPort: http.port,
      mobileProtocolPort: mobilePort,
    },
  });
  const provisioner = runtime.sshAuthorizedKeyProvisioner as SshAuthorizedKeyProvisioner;
  assert.ok(provisioner, "production runtime must expose the authorized_keys provisioner");
  app.use(
    "/api/mobile/ssh/authorized-keys",
    createSshAuthorizedKeyRouter({
      provisioner,
      requireOwner: ownerMiddleware,
      csrfProtection: csrfMiddleware,
    }),
  );
  const { ingress } = await startSshDirectProtocolIngress(runtime, {
    database,
    gatewayHttpPort: http.port,
    policy,
    port: mobilePort,
    handshakeTimeoutMs: 1_000,
    revalidateIntervalMs: 20,
    onAuthorizationRevoked: ({ deviceId, route: revokedRoute }) => {
      provisioner.removeDeviceRoute(deviceId, revokedRoute, "authorization_revoked");
    },
  });
  attachSshDirectIngress(runtime, ingress);

  const clients: PseudoNoiseClient[] = [];
  try {
    const grants: MobileGrant[] = [{
      capability: "sessions.read",
      resource: { kind: "gateway", id: runtime.gateway.gatewayId },
      constraints: {},
    }];
    const pairingCode = Buffer.alloc(32, 0x42).toString("base64url");
    const created = runtime.identityService.createPairingIntent({
      userId: OWNER,
      gatewayDisplayName: "SSH Root Gateway",
      gatewayPublicBundle: runtime.gateway.publicBundle,
      routes: [route],
      requestedGrants: grants,
      pairingCode,
      ttlMs: 5 * 60_000,
    });
    assert.equal(created.ok, true, created.ok ? "" : created.error.code);
    if (!created.ok) throw new Error("pairing intent creation failed");
    const bootstrap = created.value.bootstrap;
    const bootstrapDigest = mobilePairingBootstrapDigest(bootstrap);
    const device = deviceFixture(NOW);
    const nonce = Buffer.alloc(32, 7).toString("base64url");
    const transcript = buildMobilePairingTranscript({
      gatewayId: bootstrap.gateway.id,
      gatewayFingerprint: bootstrap.gateway.keyFingerprint,
      intentId: bootstrap.intentId,
      pairingCodeHash: hashMobilePairingCode(pairingCode),
      deviceBundle: device.bundle,
      deviceFingerprint: deviceKeyFingerprint(device.bundle),
      grants,
      nonce,
      issuedAt: NOW,
    });
    const enrollmentSignature = crypto.sign(null, transcript, device.privateKey).toString("base64url");

    const uploader = createGatewaySshAuthorizedKeyUploader({
      gatewayHttpOrigin: http.url,
      gatewayHttpPort: http.port,
      now: () => NOW,
      signDeviceMutation: async (payload) =>
        crypto.sign(
          null,
          sshAuthorizedKeyProofTranscript(payload),
          device.privateKey,
        ).toString("base64url"),
    });

    assert.equal(readFileSync(authorizedKeys, "utf8"), "");
    const firstKey = sshPublicKeyFixture();
    const installFirst = {
      gatewayId: runtime.gateway.gatewayId,
      deviceId: device.bundle.deviceId,
      bootstrapDigest,
      route,
      routeHandle: SSH_ROUTE_HANDLE_1,
      keyHandle: SSH_KEY_HANDLE_1,
      publicKey: firstKey.publicKey,
      keyFingerprint: firstKey.fingerprint,
      authorizedKeysLine: formatSshAuthorizedKeysLine(route, firstKey.publicKey),
      authorization: {
        kind: "pairing-enrollment" as const,
        bootstrap,
        devicePublicBundle: device.bundle,
        requestedGrants: grants,
        nonce,
        issuedAt: NOW,
        signature: enrollmentSignature,
      },
    };
    const invalidProof = await fetch(
      `${http.url}/api/mobile/ssh/authorized-keys/pairing/upsert`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          gatewayId: installFirst.gatewayId,
          deviceId: installFirst.deviceId,
          bootstrapDigest: installFirst.bootstrapDigest,
          route: installFirst.route,
          routeHandle: installFirst.routeHandle,
          keyHandle: installFirst.keyHandle,
          publicKey: installFirst.publicKey,
          bootstrap,
          devicePublicBundle: device.bundle,
          requestedGrants: grants,
          nonce,
          issuedAt: NOW,
          signature: "x".repeat(86),
        }),
      },
    );
    assert.equal(invalidProof.status, 403);
    assert.equal(readFileSync(authorizedKeys, "utf8"), "");
    await uploader(installFirst);
    const provisioned = readFileSync(authorizedKeys, "utf8");
    assert.match(
      provisioned,
      new RegExp(`^restrict,port-forwarding,permitopen="127\\.0\\.0\\.1:${mobilePort}" ssh-ed25519 `, "mu"),
    );
    assert.match(provisioned, new RegExp(`gw=${runtime.gateway.gatewayId}`, "u"));
    assert.match(provisioned, new RegExp(`dev=${device.bundle.deviceId}`, "u"));
    assert.match(provisioned, new RegExp(`key=${firstKey.fingerprint.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "u"));
    assert.equal(provisioner.isFingerprintActive(device.bundle.deviceId, firstKey.fingerprint), true);
    assert.deepEqual(openSshKeyFingerprints(authorizedKeys), [firstKey.fingerprint]);

    const ownerDenied = await fetch(`${http.url}/api/mobile/ssh/authorized-keys`);
    assert.equal(ownerDenied.status, 401);
    const ownerList = await fetch(`${http.url}/api/mobile/ssh/authorized-keys`, {
      headers: { "x-test-owner": OWNER },
    });
    assert.equal(ownerList.status, 200);
    assert.equal(((await ownerList.json()) as { ok: boolean }).ok, true);
    const ownerDeleteDenied = await fetch(
      `${http.url}/api/mobile/ssh/authorized-keys/${SSH_ROUTE_HANDLE_1}`,
      { method: "DELETE", headers: { "x-test-owner": OWNER } },
    );
    assert.equal(ownerDeleteDenied.status, 403);

    const emptyDigest = mobileGrantSetDigest([]);
    const pending = await PseudoNoiseClient.connect(
      mobilePort,
      binding(runtime, device, emptyDigest, bootstrapDigest, route),
      device.bundle,
    );
    clients.push(pending);
    await pending.hello();
    const enroll = await pending.request(
      "pairing.enroll",
      {
        requestId: REQUEST_ID,
        bootstrap,
        devicePublicBundle: device.bundle,
        platform: "android",
        displayLabel: "SSH Root Phone",
        requestedGrants: grants,
        nonce,
        issuedAt: NOW,
        signature: enrollmentSignature,
      },
      REQUEST_ID.slice("mpr:v1:".length),
    );
    assert.equal(enroll.ok, true, JSON.stringify(enroll));
    const approved = runtime.identityService.approvePairingRequest({
      requestId: REQUEST_ID,
      actorUserId: OWNER,
      approvedGrants: grants,
    });
    assert.equal(approved.ok, true, approved.ok ? "" : approved.error.code);
    await pending.closeAndWait();

    const approvedBinding = binding(
      runtime,
      device,
      mobileGrantSetDigest(grants),
      bootstrapDigest,
      route,
    );
    const live = await PseudoNoiseClient.connect(mobilePort, approvedBinding, device.bundle);
    clients.push(live);
    await live.hello();
    const capabilities = await live.request("capability.list", { pageSize: 32 });
    assert.equal(capabilities.ok, true);

    const secondKey = sshPublicKeyFixture();
    await uploader({
      gatewayId: runtime.gateway.gatewayId,
      deviceId: device.bundle.deviceId,
      bootstrapDigest,
      route,
      routeHandle: SSH_ROUTE_HANDLE_2,
      keyHandle: SSH_KEY_HANDLE_2,
      publicKey: secondKey.publicKey,
      keyFingerprint: secondKey.fingerprint,
      authorizedKeysLine: formatSshAuthorizedKeysLine(route, secondKey.publicKey),
    });
    assert.equal(provisioner.isFingerprintActive(device.bundle.deviceId, firstKey.fingerprint), false);
    assert.equal(provisioner.isFingerprintActive(device.bundle.deviceId, secondKey.fingerprint), true);
    assert.deepEqual(openSshKeyFingerprints(authorizedKeys), [secondKey.fingerprint]);

    const terminalPromise = live.receive();
    const revoked = runtime.identityService.revokeDevice({
      deviceId: device.bundle.deviceId,
      actorUserId: OWNER,
    });
    assert.equal(revoked.ok, true, revoked.ok ? "" : revoked.error.code);
    const terminal = await terminalPromise;
    assert.deepEqual(terminal, {
      v: 1,
      type: "terminal",
      reason: "authorization_revoked",
      closeCode: 4012,
      messageKey: "mobile.error.authorization_revoked",
      safeToRetrySameOperation: false,
    });
    await live.waitClosed();
    assert.equal(provisioner.isFingerprintActive(device.bundle.deviceId, secondKey.fingerprint), false);
    assert.deepEqual(openSshKeyFingerprints(authorizedKeys), []);
    const thirdKey = sshPublicKeyFixture();
    await assert.rejects(async () => {
      await uploader({
        gatewayId: runtime.gateway.gatewayId,
        deviceId: device.bundle.deviceId,
        bootstrapDigest,
        route,
        routeHandle: "sshroute:v1:33333333-3333-4333-8333-333333333333",
        keyHandle: "sshkey:v1:cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        publicKey: thirdKey.publicKey,
        keyFingerprint: thirdKey.fingerprint,
        authorizedKeysLine: formatSshAuthorizedKeysLine(route, thirdKey.publicKey),
      });
    }, /ssh_key_provisioning_failed/u);
    assert.deepEqual(openSshKeyFingerprints(authorizedKeys), []);
    await assert.rejects(PseudoNoiseClient.connect(mobilePort, approvedBinding, device.bundle));
  } finally {
    for (const client of clients) await client.closeAndWait().catch(() => {});
    await ingress.close();
    await runtime.close();
    database.close();
    http.server.closeAllConnections?.();
    await new Promise<void>((resolve) => http.server.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  }
});

test("authorized_keys removal failure stays pending and reconciliation removes the old key", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "sovrel-ssh-fault-"));
  const authorizedKeys = path.join(directory, "authorized_keys");
  writeFileSync(authorizedKeys, "", "utf8");
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON");
  const mobilePort = await ephemeralPort();
  const httpPort = await ephemeralPort();
  const route: Extract<MobileRoute, { readonly kind: "ssh" }> = {
    kind: "ssh",
    host: "win-gw.example.test",
    port: 22222,
    username: "sovrel-mobile-test",
    hostKeyFingerprint: `SHA256:${"A".repeat(43)}`,
    mobileProtocolPort: mobilePort,
  };
  const policy = makeSshPolicy(route, httpPort, NOW);
  const runtime = createProductionMobileGatewayRuntime({
    database,
    masterSecret: MASTER,
    gatewayVersion: "0.1.73-ssh-fault-test",
    enabled: true,
    now: () => NOW,
    noiseEngine: pseudoNoiseEngine,
    sshAuthorizedKeyProvisioning: {
      authorizedKeysPath: authorizedKeys,
      policy,
      gatewayHttpPort: httpPort,
      mobileProtocolPort: mobilePort,
    },
  });
  const provisioner = runtime.sshAuthorizedKeyProvisioner as SshAuthorizedKeyProvisioner;
  try {
    const grants: MobileGrant[] = [{
      capability: "sessions.read",
      resource: { kind: "gateway", id: runtime.gateway.gatewayId },
      constraints: {},
    }];
    const pairingCode = Buffer.alloc(32, 0x43).toString("base64url");
    const created = runtime.identityService.createPairingIntent({
      userId: OWNER,
      gatewayDisplayName: "Fault Gateway",
      gatewayPublicBundle: runtime.gateway.publicBundle,
      routes: [route],
      requestedGrants: grants,
      pairingCode,
      ttlMs: 5 * 60_000,
    });
    assert.equal(created.ok, true);
    if (!created.ok) throw new Error("pairing intent failed");
    const bootstrap = created.value.bootstrap;
    const bootstrapDigest = mobilePairingBootstrapDigest(bootstrap);
    const device = deviceFixture(NOW);
    const nonce = Buffer.alloc(32, 8).toString("base64url");
    const transcript = buildMobilePairingTranscript({
      gatewayId: bootstrap.gateway.id,
      gatewayFingerprint: bootstrap.gateway.keyFingerprint,
      intentId: bootstrap.intentId,
      pairingCodeHash: hashMobilePairingCode(pairingCode),
      deviceBundle: device.bundle,
      deviceFingerprint: deviceKeyFingerprint(device.bundle),
      grants,
      nonce,
      issuedAt: NOW,
    });
    const signature = crypto.sign(null, transcript, device.privateKey).toString("base64url");
    const key = sshPublicKeyFixture();
    provisioner.upsertForPairing({
      gatewayId: runtime.gateway.gatewayId,
      deviceId: device.bundle.deviceId,
      bootstrapDigest,
      route,
      routeHandle: SSH_ROUTE_HANDLE_1,
      keyHandle: SSH_KEY_HANDLE_1,
      publicKey: key.publicKey,
      bootstrap,
      devicePublicBundle: device.bundle,
      requestedGrants: grants,
      nonce,
      issuedAt: NOW,
      signature,
    });
    assert.equal(provisioner.isFingerprintActive(device.bundle.deviceId, key.fingerprint), true);
    const content = readFileSync(authorizedKeys, "utf8");
    rmSync(directory, { recursive: true, force: true });
    mkdirSync(directory, { recursive: true });
    mkdirSync(authorizedKeys);
    assert.throws(() => provisioner.removeDevice(device.bundle.deviceId, OWNER));
    const pending = database.prepare(
      "SELECT status FROM mobile_ssh_authorized_keys WHERE device_id = ?",
    ).get(device.bundle.deviceId) as { readonly status?: string } | undefined;
    assert.equal(pending?.status, "removal_pending");
    rmSync(directory, { recursive: true, force: true });
    mkdirSync(directory, { recursive: true });
    writeFileSync(authorizedKeys, content, "utf8");
    const restoredRuntime = createProductionMobileGatewayRuntime({
      database,
      masterSecret: MASTER,
      gatewayVersion: "0.1.73-ssh-fault-test",
      enabled: false,
      now: () => NOW,
      noiseEngine: pseudoNoiseEngine,
      sshAuthorizedKeyProvisioning: {
        authorizedKeysPath: authorizedKeys,
        policy,
        gatewayHttpPort: httpPort,
        mobileProtocolPort: mobilePort,
      },
    });
    restoredRuntime.sshAuthorizedKeyProvisioner!.reconcile();
    assert.equal(
      restoredRuntime.sshAuthorizedKeyProvisioner!.isFingerprintActive(
        device.bundle.deviceId,
        key.fingerprint,
      ),
      false,
    );
    assert.equal(readFileSync(authorizedKeys, "utf8"), "");
    const audit = database.prepare(
      `SELECT action, result FROM mobile_ssh_authorized_key_audit
       WHERE device_id = ? ORDER BY id`,
    ).all(device.bundle.deviceId) as Array<{ readonly action: string; readonly result: string }>;
    assert.ok(audit.some((entry) => entry.action === "upsert" && entry.result === "active"));
    assert.ok(audit.some((entry) => entry.action === "remove" && entry.result === "pending"));
    assert.ok(audit.some((entry) => entry.action === "remove" && entry.result === "removed"));
    assert.throws(() =>
      database.prepare(
        "UPDATE mobile_ssh_authorized_key_audit SET result = 'tampered' WHERE device_id = ?",
      ).run(device.bundle.deviceId),
    );
    await restoredRuntime.close();
  } finally {
    await runtime.close().catch(() => {});
    database.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
