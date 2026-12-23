import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import express from "express";

import { createGatewaySshAuthorizedKeyUploader } from "../../mobile/src/transport/ssh/authorizedKeyProvisioning.js";
import { formatSshAuthorizedKeysLine } from "../../mobile/src/transport/ssh/routeCredentials.js";
import { deviceKeyFingerprint } from "../src/deviceTranscript.js";
import { createProductionMobileGatewayRuntime } from "../src/mobile/gateway/startup.js";
import { mobilePairingBootstrapDigest } from "../src/mobile/identity/pairingProbe.js";
import { buildMobilePairingTranscript } from "../src/mobile/identity/transcript.js";
import type { MobileGrant, MobileRoute } from "../src/mobile/identity/types.js";
import { hashMobilePairingCode } from "../src/mobile/identity/validation.js";
import {
  sshAuthorizedKeyProofTranscript,
  type SshAuthorizedKeyProvisioner,
} from "../src/mobile/ssh/index.js";
import { createSshAuthorizedKeyRouter } from "../src/mobile/ssh/authorizedKeysRouter.js";
import { ephemeralPort, listenOnEphemeralPort } from "./ephemeral-port.js";
import {
  deviceFixture,
  makeSshPolicy,
  openSshKeyFingerprints,
  pseudoNoiseEngine,
  sshPublicKeyFixture,
} from "./mobile-ssh-provisioning-test-helpers.js";

const NOW = 1_800_000_000_000;
const OWNER = "64b000000000000000000001";
const MASTER = Buffer.alloc(32, 11);

test("expired pairing bootstrap can perform mutation-signed authorized_keys cleanup", async () => {
  let currentNow = NOW;
  const directory = mkdtempSync(path.join(tmpdir(), "sovrel-ssh-expired-cleanup-"));
  const authorizedKeys = path.join(directory, "authorized_keys");
  writeFileSync(authorizedKeys, "", "utf8");
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON");
  const app = express();
  app.use(express.json({ limit: "64kb" }));
  const http = await listenOnEphemeralPort(() => createServer(app));
  const mobilePort = await ephemeralPort();
  const route: Extract<MobileRoute, { readonly kind: "ssh" }> = {
    kind: "ssh",
    host: "win-gw.example.test",
    port: 22_222,
    username: "sovrel-mobile-test",
    hostKeyFingerprint: `SHA256:${"A".repeat(43)}`,
    mobileProtocolPort: mobilePort,
  };
  const policy = makeSshPolicy(route, http.port, NOW);
  const runtime = createProductionMobileGatewayRuntime({
    database,
    masterSecret: MASTER,
    gatewayVersion: "0.1.73-ssh-expired-cleanup",
    enabled: true,
    now: () => currentNow,
    noiseEngine: pseudoNoiseEngine,
    sshAuthorizedKeyProvisioning: {
      authorizedKeysPath: authorizedKeys,
      policy,
      gatewayHttpPort: http.port,
      mobileProtocolPort: mobilePort,
    },
  });
  const provisioner = runtime.sshAuthorizedKeyProvisioner as SshAuthorizedKeyProvisioner;
  app.use(
    "/api/mobile/ssh/authorized-keys",
    createSshAuthorizedKeyRouter({
      provisioner,
      requireOwner: (_req, res) => res.status(401).end(),
      csrfProtection: (_req, _res, next) => next(),
    }),
  );
  try {
    const grants: MobileGrant[] = [{
      capability: "sessions.read",
      resource: { kind: "gateway", id: runtime.gateway.gatewayId },
      constraints: {},
    }];
    const pairingCode = Buffer.alloc(32, 0x46).toString("base64url");
    const created = runtime.identityService.createPairingIntent({
      userId: OWNER,
      gatewayDisplayName: "Expired Cleanup Gateway",
      gatewayPublicBundle: runtime.gateway.publicBundle,
      routes: [route],
      requestedGrants: grants,
      pairingCode,
      ttlMs: 60_000,
    });
    assert.equal(created.ok, true);
    if (!created.ok) throw new Error("pairing intent failed");
    const bootstrap = created.value.bootstrap;
    const bootstrapDigest = mobilePairingBootstrapDigest(bootstrap);
    const device = deviceFixture(NOW);
    const nonce = Buffer.alloc(32, 0x13).toString("base64url");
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
    const enrollmentSignature = crypto
      .sign(null, transcript, device.privateKey)
      .toString("base64url");
    const key = sshPublicKeyFixture();
    const routeHandle = "sshroute:v1:11111111-1111-4111-8111-111111111111";
    const keyHandle = "sshkey:v1:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const signMutation = (action: "upsert" | "remove") =>
      crypto.sign(
        null,
        sshAuthorizedKeyProofTranscript({
          v: 1,
          type: "mobile-ssh-authorized-key",
          action,
          gatewayId: runtime.gateway.gatewayId,
          deviceId: device.bundle.deviceId,
          bootstrapDigest,
          route,
          routeHandle,
          keyHandle,
          publicKey: key.publicKey,
          issuedAt: NOW,
          nonce,
        }),
        device.privateKey,
      ).toString("base64url");
    const uploader = createGatewaySshAuthorizedKeyUploader({
      gatewayHttpOrigin: http.url,
      gatewayHttpPort: http.port,
      now: () => currentNow,
      signDeviceMutation: async (payload) =>
        crypto.sign(null, sshAuthorizedKeyProofTranscript(payload), device.privateKey)
          .toString("base64url"),
    });
    const authorization = {
      kind: "pairing-enrollment" as const,
      bootstrap,
      devicePublicBundle: device.bundle,
      requestedGrants: grants,
      nonce,
      issuedAt: NOW,
      signature: enrollmentSignature,
      mutationSignature: signMutation("upsert"),
    };
    await uploader({
      gatewayId: runtime.gateway.gatewayId,
      deviceId: device.bundle.deviceId,
      bootstrapDigest,
      route,
      routeHandle,
      keyHandle,
      publicKey: key.publicKey,
      keyFingerprint: key.fingerprint,
      authorizedKeysLine: formatSshAuthorizedKeysLine(route, key.publicKey),
      authorization,
    });
    assert.deepEqual(openSshKeyFingerprints(authorizedKeys), [key.fingerprint]);

    currentNow = bootstrap.expiresAt + 1_000;
    runtime.identityRepository.expirePairingState(currentNow);
    const removal = {
      gatewayId: runtime.gateway.gatewayId,
      deviceId: device.bundle.deviceId,
      bootstrapDigest,
      route,
      routeHandle,
      keyHandle,
      publicKey: key.publicKey,
      keyFingerprint: key.fingerprint,
      authorization,
    };
    await assert.rejects(async () => uploader.remove!(removal), /ssh_key_provisioning_failed/u);
    assert.deepEqual(openSshKeyFingerprints(authorizedKeys), [key.fingerprint]);
    await uploader.remove!({
      ...removal,
      authorization: { ...authorization, mutationSignature: signMutation("remove") },
    });
    assert.deepEqual(openSshKeyFingerprints(authorizedKeys), []);
    assert.equal(readFileSync(authorizedKeys, "utf8"), "");
  } finally {
    await runtime.close();
    database.close();
    http.server.closeAllConnections?.();
    await new Promise<void>((resolve) => http.server.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  }
});
