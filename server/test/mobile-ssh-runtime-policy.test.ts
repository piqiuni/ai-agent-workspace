import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { encodeMobileNoisePreamble } from "../../mobile/src/transport/mobileNoisePreamble.js";
import {
  deviceKeyFingerprint,
  type DevicePublicBundle,
} from "../src/deviceTranscript.js";
import { createMobileGatewayRuntime } from "../src/mobile/gateway/runtime.js";
import { mobileGrantSetDigest } from "../src/mobile/identity/capabilities.js";
import { mobilePairingBootstrapDigest } from "../src/mobile/identity/pairingProbe.js";
import { buildMobilePairingTranscript } from "../src/mobile/identity/transcript.js";
import type { MobileGrant, MobileRoute } from "../src/mobile/identity/types.js";
import { hashMobilePairingCode } from "../src/mobile/identity/validation.js";
import {
  createSshDirectProtocolIngress,
  assertVerifiedSshDirectPolicy,
  createSshDirectPolicy,
  ensureSshAuthorizedKeySchema,
  loadSshDirectPolicyConfig,
  loadSshDirectPolicyConfigFromText,
  recordSshPairingBinding,
  sshDirectRestrictionEvidenceDigest,
  sshAuthorizedKeyRouteId,
  SSH_DIRECT_POLICY_FILE_ENV,
  SSH_DIRECT_REQUIRED_RESTRICTION_CHECKS,
  SshDirectPolicyError,
  type SshDirectPolicy,
  type SshDirectPolicyInput,
} from "../src/mobile/ssh/index.js";
import {
  attachSshDirectIngress,
  attachSshDirectRuntimePolicy,
  type SshDirectRuntimeLike,
} from "../src/mobile/ssh/runtimeIntegration.js";

const NOW = 1_800_000_000_000;
const MASTER = Buffer.alloc(32, 9);
const OWNER = "64b000000000000000000001";
const FINGERPRINT = `SHA256:${"A".repeat(43)}`;
const ROUTE: MobileRoute = {
  kind: "ssh",
  host: "win-gw.example.test",
  port: 22_222,
  username: "sovrel-mobile-test",
  hostKeyFingerprint: FINGERPRINT,
  mobileProtocolPort: 19_443,
};
const GRANTS: MobileGrant[] = [
  {
    capability: "sessions.read",
    resource: { kind: "gateway", id: "gw:v1:00000000-0000-4000-8000-000000000001" },
    constraints: {},
  },
];
const unusedNoiseEngine = {
  async startResponder(): Promise<never> {
    throw new Error("noise engine must not be used");
  },
};

function policyInput(route: MobileRoute = ROUTE): SshDirectPolicyInput {
  if (route.kind !== "ssh") throw new Error("SSH route required");
  const binding = {
    version: "ssh-direct-restriction-binding-v1" as const,
    sshEndpointHost: route.host,
    sshEndpointPort: route.port,
    sshUsername: route.username,
    mobileProtocolPort: route.mobileProtocolPort,
  };
  const baseEvidence = {
    version: "windows-openssh-restrictions-v1" as const,
    status: "verified" as const,
    opensshVersion: "OpenSSH_for_Windows_9.5p2, LibreSSL 3.8.2",
    accountKind: "dedicated-non-admin" as const,
    binding,
    checks: Object.fromEntries(
      SSH_DIRECT_REQUIRED_RESTRICTION_CHECKS.map((name) => [name, true]),
    ),
    verifiedAt: NOW,
  };
  return {
    route,
    hostKeyAlgorithm: "ssh-ed25519",
    evidence: {
      ...baseEvidence,
      evidenceDigest: sshDirectRestrictionEvidenceDigest(baseEvidence),
    },
    maxConnections: 4,
  };
}

function policyFor(route: MobileRoute = ROUTE): SshDirectPolicy {
  return createSshDirectPolicy(policyInput(route), {
    gatewayHttpPort: 8060,
    now: NOW,
  });
}

function failureCode(error: unknown): string | null {
  return error instanceof SshDirectPolicyError ? error.code : null;
}

function deviceFixture(): {
  readonly bundle: DevicePublicBundle;
  readonly signingPrivateKey: crypto.KeyObject;
} {
  const signing = crypto.generateKeyPairSync("ed25519");
  const encryption = crypto.generateKeyPairSync("x25519");
  const bundle: DevicePublicBundle = {
    version: "device-public-bundle-v1",
    deviceId: "dev:v1:44444444-4444-4444-8444-444444444444",
    ed25519PublicKey: (
      signing.publicKey.export({ format: "jwk" }) as { readonly x: string }
    ).x,
    x25519PublicKey: (
      encryption.publicKey.export({ format: "jwk" }) as { readonly x: string }
    ).x,
    signingAlgorithm: "Ed25519",
    encryptionAlgorithm: "X25519",
    keyEpoch: 3,
    createdAt: NOW - 500,
  };
  return { bundle, signingPrivateKey: signing.privateKey };
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const port = address.port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port === 8060 ? freePort() : port;
}

test("SSH policy file loading requires a verified policy bound to the runtime ports", () => {
  const serialized = JSON.stringify(policyInput());
  const loaded = loadSshDirectPolicyConfigFromText(serialized, {
    gatewayHttpPort: 8060,
    mobileProtocolPort: 19_443,
    now: NOW,
  });
  assert.equal(loaded.descriptor.host, ROUTE.host);
  assert.equal(loaded.evidence.restrictionsVerified, true);
  assert.throws(
    () =>
      loadSshDirectPolicyConfigFromText(serialized, {
        gatewayHttpPort: 8060,
        mobileProtocolPort: 19_444,
        now: NOW,
      }),
    /mobile_ssh_direct_policy_port_mismatch/,
  );
  assert.throws(
    () =>
      loadSshDirectPolicyConfigFromText("{", {
        gatewayHttpPort: 8060,
        mobileProtocolPort: 19_443,
        now: NOW,
      }),
    /mobile_ssh_direct_policy_invalid/,
  );
  assert.throws(
    () =>
      loadSshDirectPolicyConfig(
        {},
        {
          gatewayHttpPort: 8060,
          mobileProtocolPort: 19_443,
          now: NOW,
        },
      ),
    /mobile_ssh_direct_policy_required/,
  );

  const directory = mkdtempSync(path.join(tmpdir(), "sovrel-ssh-policy-"));
  try {
    const validPath = path.join(directory, "policy.json");
    writeFileSync(validPath, serialized, "utf8");
    const fromFile = loadSshDirectPolicyConfig(
      { [SSH_DIRECT_POLICY_FILE_ENV]: validPath },
      {
        gatewayHttpPort: 8060,
        mobileProtocolPort: 19_443,
        now: NOW,
      },
    );
    assert.equal(fromFile.descriptor.mobileProtocolPort, 19_443);

    const oversizedPath = path.join(directory, "oversized.json");
    writeFileSync(oversizedPath, " ".repeat(65_537), "utf8");
    assert.throws(
      () =>
        loadSshDirectPolicyConfig(
          { [SSH_DIRECT_POLICY_FILE_ENV]: oversizedPath },
          {
            gatewayHttpPort: 8060,
            mobileProtocolPort: 19_443,
            now: NOW,
          },
        ),
      /mobile_ssh_direct_policy_invalid/,
    );

    assert.throws(
      () =>
        loadSshDirectPolicyConfig(
          { [SSH_DIRECT_POLICY_FILE_ENV]: path.join(directory, "missing.json") },
          {
            gatewayHttpPort: 8060,
            mobileProtocolPort: 19_443,
            now: NOW,
          },
        ),
      /mobile_ssh_direct_policy_unreadable/,
    );
    assert.throws(
      () =>
        loadSshDirectPolicyConfig(
          { [SSH_DIRECT_POLICY_FILE_ENV]: directory },
          {
            gatewayHttpPort: 8060,
            mobileProtocolPort: 19_443,
            now: NOW,
          },
        ),
      /mobile_ssh_direct_policy_invalid/,
    );
    const linkPath = path.join(directory, "policy-link.json");
    try {
      symlinkSync(validPath, linkPath, "file");
      assert.throws(
        () =>
          loadSshDirectPolicyConfig(
            { [SSH_DIRECT_POLICY_FILE_ENV]: linkPath },
            {
              gatewayHttpPort: 8060,
              mobileProtocolPort: 19_443,
              now: NOW,
            },
          ),
        /mobile_ssh_direct_policy_invalid/,
      );
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !("code" in error) ||
        !["EPERM", "EACCES", "ENOSYS"].includes(String(error.code))
      ) {
        throw error;
      }
    }

    const cloned = JSON.parse(JSON.stringify(loaded)) as SshDirectPolicy;
    assert.throws(
      () =>
        assertVerifiedSshDirectPolicy(cloned, {
          gatewayHttpPort: 8060,
          mobileProtocolPort: 19_443,
        }),
      (error) => failureCode(error) === "ssh_direct_unverified",
    );
  } finally {
    const resolved = path.resolve(directory);
    const tempRoot = path.resolve(tmpdir());
    if (existsSync(resolved) && resolved.startsWith(`${tempRoot}${path.sep}`)) {
      rmSync(resolved, { recursive: true, force: true });
    }
  }
});

test("SSH runtime policy blocks mismatched pairing intents and stored approvals", async () => {
  const database = new DatabaseSync(":memory:");
  const runtime = createMobileGatewayRuntime({
    database,
    masterSecret: MASTER,
    gatewayVersion: "0.1.73-ssh-policy-test",
    enabled: true,
    now: () => NOW,
    noiseEngine: unusedNoiseEngine,
  });
  try {
    const policy = policyFor();
    attachSshDirectRuntimePolicy(runtime, policy, {
      gatewayHttpPort: 8060,
      mobileProtocolPort: 19_443,
    });
    const mismatchedRoute: MobileRoute = {
      ...ROUTE,
      hostKeyFingerprint: `SHA256:${"B".repeat(43)}`,
    };
    const denied = runtime.identityService.createPairingIntent({
      userId: OWNER,
      gatewayDisplayName: "SSH Policy Gateway",
      gatewayPublicBundle: runtime.gateway.publicBundle,
      routes: [mismatchedRoute],
      requestedGrants: GRANTS,
      pairingCode: Buffer.alloc(32, 0x42).toString("base64url"),
      ttlMs: 5 * 60_000,
    });
    assert.equal(denied.ok, false);
    if (!denied.ok) {
      assert.equal(denied.error.code, "ssh_direct_policy_required");
    }
    const allowed = runtime.identityService.createPairingIntent({
      userId: OWNER,
      gatewayDisplayName: "SSH Policy Gateway",
      gatewayPublicBundle: runtime.gateway.publicBundle,
      routes: [ROUTE],
      requestedGrants: GRANTS,
      pairingCode: Buffer.alloc(32, 0x43).toString("base64url"),
      ttlMs: 5 * 60_000,
    });
    assert.equal(allowed.ok, true);
  } finally {
    await runtime.close();
    database.close();
  }

  let createCalls = 0;
  let approveCalls = 0;
  const okResult = Object.freeze({ ok: true as const, value: Object.freeze({}) });
  const fakeRuntime = {
    identityService: {
      createPairingIntent() {
        createCalls += 1;
        return okResult;
      },
      approvePairingRequest() {
        approveCalls += 1;
        return okResult;
      },
      revokeDevice() {
        return okResult;
      },
    },
    identityRepository: {
      findPairingRequestById(id: string) {
        return id === "request" ? { intentId: "intent" } : null;
      },
      findIntentById(id: string) {
        return id === "intent" ? { routes: [{ ...ROUTE, port: 22_223 }] } : null;
      },
    },
  } as unknown as SshDirectRuntimeLike;
  attachSshDirectRuntimePolicy(fakeRuntime, policyFor(), {
    gatewayHttpPort: 8060,
    mobileProtocolPort: 19_443,
  });
  const rejectedCreate = fakeRuntime.identityService.createPairingIntent({
    routes: [{ ...ROUTE, username: "sovrel-other" }],
  } as never) as { readonly error?: { readonly code?: string } };
  assert.equal(rejectedCreate.error?.code, "ssh_direct_policy_required");
  const rejectedApprove = fakeRuntime.identityService.approvePairingRequest({
    requestId: "request",
  } as never) as { readonly error?: { readonly code?: string } };
  assert.equal(rejectedApprove.error?.code, "ssh_direct_policy_required");
  assert.equal(createCalls, 0);
  assert.equal(approveCalls, 0);
});

test("SSH ingress attachment uses the runtime hook or immediately revokes active tunnels", () => {
  const ingress = {
    async revokeDevice(): Promise<void> {},
    async close(): Promise<void> {},
  };
  let hooked: typeof ingress | null = null;
  const hookRuntime = {
    identityService: {
      createPairingIntent() {
        throw new Error("unused");
      },
      approvePairingRequest() {
        throw new Error("unused");
      },
      revokeDevice() {
        return { ok: true as const, value: {} };
      },
    },
    identityRepository: {},
    attachSshIngress(value: typeof ingress) {
      hooked = value;
    },
  } as unknown as SshDirectRuntimeLike;
  attachSshDirectIngress(hookRuntime, ingress);
  assert.equal(hooked, ingress);

  let revocationCalls = 0;
  const fallbackRuntime = {
    identityService: {
      createPairingIntent() {
        throw new Error("unused");
      },
      approvePairingRequest() {
        throw new Error("unused");
      },
      revokeDevice() {
        return { ok: true as const, value: {} };
      },
    },
    identityRepository: {},
  } as unknown as SshDirectRuntimeLike;
  attachSshDirectIngress(fallbackRuntime, {
    async revokeDevice(deviceId) {
      assert.equal(deviceId, "dev:v1:00000000-0000-4000-8000-000000000001");
      revocationCalls += 1;
    },
    async close() {},
  });
  const revoked = fallbackRuntime.identityService.revokeDevice({
    deviceId: "dev:v1:00000000-0000-4000-8000-000000000001",
    actorUserId: OWNER,
  });
  assert.equal(revoked.ok, true);
  assert.equal(revocationCalls, 1);
});

test("SSH device revocation closes the active tunnel immediately without waiting for polling", async () => {
  const mobileProtocolPort = await freePort();
  const route: MobileRoute = {
    ...ROUTE,
    mobileProtocolPort,
  };
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON");
  let authorizedResolve!: () => void;
  const authorized = new Promise<void>((resolve) => {
    authorizedResolve = resolve;
  });
  const noiseEngine = {
    async startResponder() {
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
      authorizedResolve();
      return {
        async readInitiatorMessage(): Promise<Uint8Array> {
          return new Uint8Array();
        },
        async createResponderMessage(): Promise<Uint8Array> {
          return new Uint8Array();
        },
        async finish(): Promise<never> {
          throw new Error("handshake must not finish during revocation test");
        },
        async abort(): Promise<void> {},
      };
    },
  };
  const runtime = createMobileGatewayRuntime({
    database,
    masterSecret: MASTER,
    gatewayVersion: "0.1.73-ssh-immediate-revoke",
    enabled: true,
    now: () => NOW,
    noiseEngine,
  });
  const policy = policyFor(route);
  const grants: MobileGrant[] = [
    {
      capability: "sessions.read",
      resource: { kind: "gateway", id: runtime.gateway.gatewayId },
      constraints: {},
    },
  ];
  const ingress = createSshDirectProtocolIngress(runtime, {
    database,
    gatewayHttpPort: 8060,
    policy,
    port: mobileProtocolPort,
    handshakeTimeoutMs: 5_000,
    revalidateIntervalMs: 60_000,
  });
  let socket: net.Socket | null = null;
  try {
    attachSshDirectRuntimePolicy(runtime, policy, {
      gatewayHttpPort: 8060,
      mobileProtocolPort,
    });
    await ingress.listen();
    attachSshDirectIngress(runtime, ingress);
    const pairingCode = Buffer.alloc(32, 0x51).toString("base64url");
    const created = runtime.identityService.createPairingIntent({
      userId: OWNER,
      gatewayDisplayName: "SSH Immediate Revoke Gateway",
      gatewayPublicBundle: runtime.gateway.publicBundle,
      routes: [route],
      requestedGrants: grants,
      pairingCode,
      ttlMs: 5 * 60_000,
    });
    if (!created.ok) throw new Error(created.error.code);
    const bootstrap = created.value.bootstrap;
    const bootstrapDigest = mobilePairingBootstrapDigest(bootstrap);
    const device = deviceFixture();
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
    const requestId = "mpr:v1:77777777-7777-4777-8777-777777777777";
    const redeemed = runtime.identityService.redeemPairingRequest({
      requestId,
      bootstrap,
      devicePublicBundle: device.bundle,
      platform: "android",
      displayLabel: "SSH Immediate Revoke Phone",
      requestedGrants: grants,
      nonce,
      issuedAt: NOW,
      signature: crypto
        .sign(null, transcript, device.signingPrivateKey)
        .toString("base64url"),
    });
    assert.equal(redeemed.ok, true);
    const approved = runtime.identityService.approvePairingRequest({
      requestId,
      actorUserId: OWNER,
      approvedGrants: grants,
    });
    assert.equal(approved.ok, true);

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
      route,
      bootstrapDigest: Uint8Array.from(Buffer.from(bootstrapDigest, "hex")),
      connectionNonce: crypto.randomBytes(32),
    };
    assert.equal(
      recordSshPairingBinding(
        {
          database,
          gatewayId: runtime.gateway.gatewayId,
          gatewayKeyEpoch: runtime.gateway.keyEpoch,
          gatewayPublicBundle: runtime.gateway.publicBundle,
          gatewayHttpPort: 8060,
          mobileProtocolPort,
          policy,
          identityService: runtime.identityService,
          identityRepository: runtime.identityRepository,
          now: () => NOW,
        },
        {
          bootstrap,
          binding: binding as never,
          devicePublicBundle: device.bundle,
          expectedUserId: OWNER,
        },
      ),
      true,
    );
    ensureSshAuthorizedKeySchema(database);
    database.prepare(
      `INSERT INTO mobile_ssh_authorized_keys (
        gateway_id, device_id, user_id, intent_id, bootstrap_digest,
        route_id, route_handle, key_handle, key_fingerprint, public_key,
        route_json, status, removal_reason, created_at, updated_at, removed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?, NULL)`,
    ).run(
      runtime.gateway.gatewayId,
      device.bundle.deviceId,
      OWNER,
      bootstrap.intentId,
      bootstrapDigest,
      sshAuthorizedKeyRouteId(route, policy),
      "sshroute:v1:11111111-1111-4111-8111-111111111111",
      "sshkey:v1:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      `SHA256:${"B".repeat(43)}`,
      `ssh-ed25519 ${"A".repeat(68)}`,
      JSON.stringify(route),
      NOW,
      NOW,
    );

    socket = net.connect({ host: "127.0.0.1", port: mobileProtocolPort });
    await new Promise<void>((resolve, reject) => {
      socket!.once("connect", resolve);
      socket!.once("error", reject);
    });
    const closed = new Promise<void>((resolve) => {
      socket!.once("close", () => resolve());
    });
    socket.write(encodeMobileNoisePreamble(binding as never, device.bundle));
    await withTimeout(
      authorized,
      2_000,
      "SSH preamble was not authorized",
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    assert.equal(ingress.stats().active, 1);

    const revoked = runtime.identityService.revokeDevice({
      deviceId: device.bundle.deviceId,
      actorUserId: OWNER,
    });
    assert.equal(revoked.ok, true);
    await withTimeout(
      closed,
      1_500,
      "SSH tunnel survived immediate revocation",
    );
    await waitFor(() => ingress.stats().active === 0, "immediate revocation cleanup");
  } finally {
    socket?.destroy();
    await ingress.close();
    await runtime.close();
    database.close();
  }
});
