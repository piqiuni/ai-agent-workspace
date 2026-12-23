import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { deviceKeyFingerprint } from "../src/deviceTranscript.js";
import { createProductionMobileGatewayRuntime } from "../src/mobile/gateway/startup.js";
import { mobileGrantSetDigest } from "../src/mobile/identity/capabilities.js";
import { mobilePairingBootstrapDigest } from "../src/mobile/identity/pairingProbe.js";
import { buildMobilePairingTranscript } from "../src/mobile/identity/transcript.js";
import type { MobileGrant, MobileRoute } from "../src/mobile/identity/types.js";
import { hashMobilePairingCode } from "../src/mobile/identity/validation.js";
import {
  authorizeSshNoiseConnection,
  ensureSshDirectBindingSchema,
  recordSshPairingBinding,
  sshAuthorizedKeyProofTranscript,
  type SshAuthorizedKeyProvisioner,
} from "../src/mobile/ssh/index.js";
import {
  deviceFixture,
  makeSshPolicy,
  openSshKeyFingerprints,
  pseudoNoiseEngine,
  sshPublicKeyFixture,
} from "./mobile-ssh-provisioning-test-helpers.js";

const NOW = 1_800_000_000_000;
const OWNER = "64b000000000000000000001";
const MASTER = Buffer.alloc(32, 13);
const ROUTE: Extract<MobileRoute, { readonly kind: "ssh" }> = {
  kind: "ssh",
  host: "win-gw.example.test",
  port: 22_222,
  username: "sovrel-mobile-test",
  hostKeyFingerprint: `SHA256:${"A".repeat(43)}`,
  mobileProtocolPort: 19_448,
};
const RELAY_ROUTE: MobileRoute = {
  kind: "relay",
  origin: "wss://relay.example.test",
  routeId: "route_relay_repair_1234",
};

test("Relay-only re-pair supersedes old SSH keys, bindings, and authorization", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "sovrel-ssh-repair-"));
  const authorizedKeys = path.join(directory, "authorized_keys");
  writeFileSync(authorizedKeys, "", "utf8");
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON");
  ensureSshDirectBindingSchema(database);
  const policy = makeSshPolicy(ROUTE, 8_060, NOW);
  const runtime = createProductionMobileGatewayRuntime({
    database,
    masterSecret: MASTER,
    gatewayVersion: "0.1.73-ssh-repair-test",
    enabled: true,
    now: () => NOW,
    noiseEngine: pseudoNoiseEngine,
    gatewayHttpPort: 8_060,
    sshMobileProtocolPort: ROUTE.mobileProtocolPort,
    sshAuthorizedKeyProvisioning: {
      authorizedKeysPath: authorizedKeys,
      policy,
      gatewayHttpPort: 8_060,
      mobileProtocolPort: ROUTE.mobileProtocolPort,
    },
  });
  const provisioner = runtime.sshAuthorizedKeyProvisioner as SshAuthorizedKeyProvisioner;
  try {
    const grants: MobileGrant[] = [{
      capability: "sessions.read",
      resource: { kind: "gateway", id: runtime.gateway.gatewayId },
      constraints: {},
    }];
    const device = deviceFixture(NOW);
    const pairingCode = Buffer.alloc(32, 0x48).toString("base64url");
    const created = runtime.identityService.createPairingIntent({
      userId: OWNER,
      gatewayDisplayName: "SSH Supersession Gateway",
      gatewayPublicBundle: runtime.gateway.publicBundle,
      routes: [ROUTE],
      requestedGrants: grants,
      pairingCode,
      ttlMs: 5 * 60_000,
    });
    assert.equal(created.ok, true);
    if (!created.ok) throw new Error("pairing intent failed");
    const bootstrap = created.value.bootstrap;
    const bootstrapDigest = mobilePairingBootstrapDigest(bootstrap);
    const nonce = Buffer.alloc(32, 0x21).toString("base64url");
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
    const routeHandle = "sshroute:v1:11111111-1111-4111-8111-111111111111";
    const keyHandle = "sshkey:v1:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const proof = {
      v: 1 as const,
      type: "mobile-ssh-authorized-key" as const,
      action: "upsert" as const,
      gatewayId: runtime.gateway.gatewayId,
      deviceId: device.bundle.deviceId,
      bootstrapDigest,
      route: ROUTE,
      routeHandle,
      keyHandle,
      publicKey: key.publicKey,
      issuedAt: NOW,
      nonce,
    };
    provisioner.upsertForPairing({
      ...proof,
      bootstrap,
      devicePublicBundle: device.bundle,
      requestedGrants: grants,
      signature,
      mutationSignature: crypto
        .sign(null, sshAuthorizedKeyProofTranscript(proof), device.privateKey)
        .toString("base64url"),
    });
    const firstRequest = "mpr:v1:77777777-7777-4777-8777-777777777777";
    const firstRedeem = runtime.identityService.redeemPairingRequest({
      requestId: firstRequest,
      bootstrap,
      devicePublicBundle: device.bundle,
      platform: "android",
      displayLabel: "SSH Repair Phone",
      requestedGrants: grants,
      nonce,
      issuedAt: NOW,
      signature,
    });
    assert.equal(firstRedeem.ok, true);
    const firstApprove = runtime.identityService.approvePairingRequest({
      requestId: firstRequest,
      actorUserId: OWNER,
      approvedGrants: grants,
    });
    assert.equal(firstApprove.ok, true, firstApprove.ok ? "" : firstApprove.error.code);
    const binding = {
      protocol: "Noise_IK_25519_ChaChaPoly_BLAKE2s" as const,
      protocolVersion: 1 as const,
      gatewayId: runtime.gateway.gatewayId,
      deviceId: device.bundle.deviceId,
      gatewayKeyEpoch: runtime.gateway.keyEpoch,
      deviceKeyEpoch: device.bundle.keyEpoch,
      capabilitySetDigest: Uint8Array.from(
        Buffer.from(mobileGrantSetDigest(grants), "hex"),
      ),
      route: ROUTE,
      bootstrapDigest: Uint8Array.from(Buffer.from(bootstrapDigest, "hex")),
      connectionNonce: crypto.randomBytes(32),
    };
    const dependencies = {
      database,
      gatewayId: runtime.gateway.gatewayId,
      gatewayKeyEpoch: runtime.gateway.keyEpoch,
      gatewayPublicBundle: runtime.gateway.publicBundle,
      gatewayHttpPort: 8_060,
      mobileProtocolPort: ROUTE.mobileProtocolPort,
      policy,
      identityService: runtime.identityService,
      identityRepository: runtime.identityRepository,
      now: () => NOW,
    };
    assert.equal(
      recordSshPairingBinding(dependencies, {
        bootstrap,
        binding,
        devicePublicBundle: device.bundle,
        expectedUserId: OWNER,
      }),
      true,
    );
    assert.ok(
      authorizeSshNoiseConnection(dependencies, {
        binding,
        devicePublicBundle: device.bundle,
      }),
    );

    const repairCode = Buffer.alloc(32, 0x49).toString("base64url");
    const repairIntent = runtime.identityService.createPairingIntent({
      userId: OWNER,
      gatewayDisplayName: "SSH Supersession Gateway",
      gatewayPublicBundle: runtime.gateway.publicBundle,
      routes: [RELAY_ROUTE],
      requestedGrants: grants,
      pairingCode: repairCode,
      ttlMs: 5 * 60_000,
    });
    assert.equal(repairIntent.ok, true);
    if (!repairIntent.ok) throw new Error("repair intent failed");
    const repairBootstrap = repairIntent.value.bootstrap;
    const repairNonce = Buffer.alloc(32, 0x22).toString("base64url");
    const repairTranscript = buildMobilePairingTranscript({
      gatewayId: repairBootstrap.gateway.id,
      gatewayFingerprint: repairBootstrap.gateway.keyFingerprint,
      intentId: repairBootstrap.intentId,
      pairingCodeHash: hashMobilePairingCode(repairCode),
      deviceBundle: device.bundle,
      deviceFingerprint: deviceKeyFingerprint(device.bundle),
      grants,
      nonce: repairNonce,
      issuedAt: NOW,
    });
    const repairSignature = crypto
      .sign(null, repairTranscript, device.privateKey)
      .toString("base64url");
    const repairRequest = "mpr:v1:88888888-8888-4888-8888-888888888888";
    const repairRedeem = runtime.identityService.redeemPairingRequest({
      requestId: repairRequest,
      bootstrap: repairBootstrap,
      devicePublicBundle: device.bundle,
      platform: "android",
      displayLabel: "SSH Repair Phone",
      requestedGrants: grants,
      nonce: repairNonce,
      issuedAt: NOW,
      signature: repairSignature,
    });
    assert.equal(repairRedeem.ok, true);
    const repairApprove = runtime.identityService.approvePairingRequest({
      requestId: repairRequest,
      actorUserId: OWNER,
      approvedGrants: grants,
    });
    assert.equal(repairApprove.ok, true, repairApprove.ok ? "" : repairApprove.error.code);
    assert.deepEqual(openSshKeyFingerprints(authorizedKeys), []);
    assert.equal(readFileSync(authorizedKeys, "utf8"), "");
    assert.equal(provisioner.isFingerprintActive(device.bundle.deviceId, key.fingerprint), false);
    const oldBindings = database.prepare(
      `SELECT COUNT(*) AS count FROM mobile_ssh_pairing_bindings
       WHERE device_id = ? AND intent_id = ?`,
    ).get(device.bundle.deviceId, bootstrap.intentId) as { readonly count?: number } | undefined;
    assert.equal(Number(oldBindings?.count ?? 0), 0);
    assert.equal(
      authorizeSshNoiseConnection(dependencies, {
        binding,
        devicePublicBundle: device.bundle,
      }),
      null,
    );
    assert.ok(runtime.identityRepository.listActiveGrants(device.bundle.deviceId, OWNER).length > 0);
  } finally {
    await runtime.close();
    database.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
