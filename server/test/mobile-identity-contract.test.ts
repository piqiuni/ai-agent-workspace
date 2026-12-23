import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";

import {
  deviceKeyFingerprint,
  verifyEd25519Signature,
  type DevicePublicBundle,
} from "../src/deviceTranscript.js";
import {
  isMobileGrantSubset,
  mobileGrantSetDigest,
  normalizeMobileGrants,
} from "../src/mobile/identity/capabilities.js";
import {
  buildMobilePairingTranscript,
} from "../src/mobile/identity/transcript.js";
import type {
  GatewayPublicBundle,
  MobileGrant,
  MobilePairingBootstrap,
} from "../src/mobile/identity/types.js";
import {
  gatewayKeyFingerprint,
  hashMobilePairingCode,
  normalizeMobileRoutesResult,
  parseGatewayPublicBundle,
  validateMobilePairingBootstrap,
} from "../src/mobile/identity/validation.js";

function makeGatewayBundle(): GatewayPublicBundle {
  const signing = crypto.generateKeyPairSync("ed25519");
  const encryption = crypto.generateKeyPairSync("x25519");
  return {
    version: "gateway-public-bundle-v1",
    gatewayId: `gw:v1:${crypto.randomUUID()}`,
    ed25519PublicKey: (signing.publicKey.export({ format: "jwk" }) as { x: string }).x,
    x25519PublicKey: (encryption.publicKey.export({ format: "jwk" }) as { x: string }).x,
    signingAlgorithm: "Ed25519",
    encryptionAlgorithm: "X25519",
    keyEpoch: 1,
    createdAt: 1_800_000_000_000,
  };
}

function makeDeviceBundle(): { bundle: DevicePublicBundle; privateKey: crypto.KeyObject } {
  const signing = crypto.generateKeyPairSync("ed25519");
  const encryption = crypto.generateKeyPairSync("x25519");
  return {
    privateKey: signing.privateKey,
    bundle: {
      version: "device-public-bundle-v1",
      deviceId: `dev:v1:${crypto.randomUUID()}`,
      ed25519PublicKey: (signing.publicKey.export({ format: "jwk" }) as { x: string }).x,
      x25519PublicKey: (encryption.publicKey.export({ format: "jwk" }) as { x: string }).x,
      signingAlgorithm: "Ed25519",
      encryptionAlgorithm: "X25519",
      keyEpoch: 1,
      createdAt: 1_800_000_000_000,
    },
  };
}

function baseGrant(): MobileGrant[] {
  return [
    {
      capability: "transcripts.read",
      resource: { kind: "conversation", id: "conv-1" },
      constraints: {},
    },
    {
      capability: "sessions.send",
      resource: { kind: "conversation", id: "conv-1" },
      constraints: {},
    },
  ];
}

test("gateway public bundle canonical fingerprint rejects mutation", () => {
  const bundle = makeGatewayBundle();
  const parsed = parseGatewayPublicBundle(bundle);
  assert.deepEqual(parsed, bundle);
  const fingerprint = gatewayKeyFingerprint(bundle);
  assert.match(fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(gatewayKeyFingerprint({ ...bundle }), fingerprint);
  assert.notEqual(
    gatewayKeyFingerprint({ ...bundle, keyEpoch: 2 }),
    fingerprint,
  );
  assert.equal(
    parseGatewayPublicBundle({ ...bundle, encryptionAlgorithm: "RSA" }),
    null,
  );
  assert.equal(
    parseGatewayPublicBundle({ ...bundle, unexpectedPrivateKey: "not-allowed" }),
    null,
  );
});

test("mobile pairing bootstrap needs matching fingerprint and WSS relay", () => {
  const gateway = makeGatewayBundle();
  const fingerprint = gatewayKeyFingerprint(gateway);
  const bootstrap: MobilePairingBootstrap = {
    v: "mobile-pairing-v1",
    intentId: `mpi:v1:${crypto.randomUUID()}`,
    pairingCode: crypto.randomBytes(32).toString("base64url"),
    expiresAt: 1_800_000_600_000,
    gateway: {
      id: gateway.gatewayId,
      displayName: "Windows Studio",
      keyFingerprint: fingerprint,
      publicBundle: gateway,
    },
    routes: [
      {
        kind: "ssh",
        host: "studio.example",
        port: 22,
        username: "sovrel-mobile-test",
        hostKeyFingerprint: "SHA256:abcdefghijklmnopqrstuvwxyzABCDEFGH12345",
        mobileProtocolPort: 18443,
      },
      {
        kind: "relay",
        origin: "wss://relay.example",
        routeId: "route_0123456789abcdef",
      },
    ],
  };
  const parsed = validateMobilePairingBootstrap(bootstrap, 1_800_000_000_000);
  assert.deepEqual(parsed, bootstrap);
  assert.equal(
    validateMobilePairingBootstrap(
      { ...bootstrap, expiresAt: 1_800_000_000_000 },
      1_800_000_000_000,
    ),
    null,
  );
  assert.equal(
    validateMobilePairingBootstrap({
      ...bootstrap,
      gateway: { ...bootstrap.gateway, keyFingerprint: "0".repeat(64) },
    }),
    null,
  );
  for (const mobileProtocolPort of [22, 80, 1023, 8060, 65_536]) {
    assert.equal(
      validateMobilePairingBootstrap({
        ...bootstrap,
        routes: [{
          ...bootstrap.routes[0],
          mobileProtocolPort,
        }],
      }),
      null,
    );
  }
  assert.equal(
    validateMobilePairingBootstrap({
      ...bootstrap,
      routes: [{ kind: "relay", origin: "ws://relay.example", routeId: "route_0123456789abcdef" }],
    }),
    null,
  );
  assert.equal(
    validateMobilePairingBootstrap({
      ...bootstrap,
      routes: [{
        ...bootstrap.routes[0],
        privateKey: "must-not-be-in-qr",
      }],
    }),
    null,
  );
});

test("SSH route validation uses the trusted effective HTTP port and rejects legacy v1 routes", () => {
  const route = {
    kind: "ssh" as const,
    host: "studio.example",
    port: 22222,
    username: "sovrel-mobile-test",
    hostKeyFingerprint: "SHA256:abcdefghijklmnopqrstuvwxyzABCDEFGH12345",
    mobileProtocolPort: 19000,
  };
  assert.deepEqual(normalizeMobileRoutesResult([route], 19000), {
    ok: false,
    code: "mobile_protocol_port_conflict",
  });
  assert.equal(normalizeMobileRoutesResult([route], 22000).ok, true);

  const legacyRoute = { ...route } as Record<string, unknown>;
  delete legacyRoute.mobileProtocolPort;
  assert.deepEqual(normalizeMobileRoutesResult([legacyRoute], 8060), {
    ok: false,
    code: "legacy_ssh_route_upgrade_required",
  });
});

test("mobile pairing transcript binds device, grants and gateway identity", () => {
  const gateway = makeGatewayBundle();
  const gatewayFingerprint = gatewayKeyFingerprint(gateway);
  const device = makeDeviceBundle();
  const grants = normalizeMobileGrants(baseGrant());
  assert.ok(grants);
  const codeHash = hashMobilePairingCode(crypto.randomBytes(32).toString("base64url"));
  const input = {
    gatewayId: gateway.gatewayId,
    gatewayFingerprint,
    intentId: `mpi:v1:${crypto.randomUUID()}`,
    pairingCodeHash: codeHash,
    deviceBundle: device.bundle,
    deviceFingerprint: deviceKeyFingerprint(device.bundle),
    grants,
    nonce: crypto.randomBytes(24).toString("base64url"),
    issuedAt: 1_800_000_000_000,
  };
  const transcript = buildMobilePairingTranscript(input);
  assert.deepEqual(buildMobilePairingTranscript(input), transcript);
  const signature = crypto.sign(null, transcript, device.privateKey).toString("base64url");
  assert.equal(
    verifyEd25519Signature(device.bundle.ed25519PublicKey, transcript, signature),
    true,
  );
  const changed = buildMobilePairingTranscript({
    ...input,
    grants: grants.slice().reverse(),
  });
  assert.deepEqual(changed, transcript, "grant input order must not alter transcript");
  const different = buildMobilePairingTranscript({
    ...input,
    nonce: crypto.randomBytes(24).toString("base64url"),
  });
  assert.notDeepEqual(different, transcript);
});

test("mobile grants normalize explicitly and reject wildcard or unsupported scope", () => {
  const grants = baseGrant();
  const normalized = normalizeMobileGrants([...grants, ...grants]);
  assert.ok(normalized);
  assert.equal(normalized.length, 2);
  assert.equal(new Set(normalized.map((grant) => grant.capability)).size, 2);
  assert.equal(
    mobileGrantSetDigest(normalized),
    mobileGrantSetDigest(normalized.slice().reverse()),
  );
  const subset = normalized.filter((grant) => grant.capability === "transcripts.read");
  assert.equal(isMobileGrantSubset(subset, normalized), true);
  assert.equal(isMobileGrantSubset(normalized, subset), false);

  assert.equal(
    normalizeMobileGrants([{
      capability: "gateway.root.everything",
      resource: { kind: "gateway", id: "gw-1" },
      constraints: {},
    }]),
    null,
  );
  for (const id of ["*", "all", "global"]) {
    assert.equal(
      normalizeMobileGrants([{
        capability: "sessions.read",
        resource: { kind: "conversation", id },
        constraints: {},
      }]),
      null,
    );
  }
  assert.equal(
    normalizeMobileGrants([{
      capability: "transcripts.read",
      resource: { kind: "conversation", id: "conv-1" },
      constraints: { maxAttachmentBytes: 1024 },
    }]),
    null,
    "constraint must be supported by the capability",
  );
  assert.equal(
    normalizeMobileGrants([{
      capability: "files.write",
      resource: { kind: "workspace", id: "ws-1" },
      constraints: { noShell: true, readOnly: true, expiresAt: 1_900_000_000_000 },
    }])?.length,
    1,
  );
  assert.equal(
    normalizeMobileGrants([{
      capability: "files.write",
      resource: { kind: "workspace", id: "ws-1" },
      constraints: { readOnly: false },
    }]),
    null,
  );
});
