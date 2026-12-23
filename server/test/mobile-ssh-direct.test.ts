import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";

import {
  SSH_DIRECT_REQUIRED_RESTRICTION_CHECKS,
  SshDirectPolicyError,
  assertFixedSshForwardTarget,
  createSshDirectPolicy as createStrictPolicy,
  normalizeSshHostKeyFingerprint,
  sshDirectRestrictionEvidenceDigest,
  verifyPinnedSshHostKey,
  type SshDirectPolicyOptions,
  type SshDirectPolicyInput,
} from "../src/mobile/ssh/index.js";

const FINGERPRINT_BYTES = Buffer.from(
  "0123456789abcdef0123456789abcdef",
  "utf8",
);
const FINGERPRINT = `SHA256:${FINGERPRINT_BYTES.toString("base64").replace(/=+$/, "")}`;
function checks(value = true): Record<string, boolean> {
  return Object.fromEntries(
    SSH_DIRECT_REQUIRED_RESTRICTION_CHECKS.map((name) => [name, value]),
  );
}

const EVIDENCE_BINDING = {
  version: "ssh-direct-restriction-binding-v1",
  sshEndpointHost: "win-gw.example.test",
  sshEndpointPort: 22222,
  sshUsername: "sovrel-mobile-test",
  mobileProtocolPort: 18443,
} as const;

function evidence(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const base = {
    version: "windows-openssh-restrictions-v1",
    status: "verified",
    opensshVersion: "OpenSSH_for_Windows_9.5p2, LibreSSL 3.8.2",
    accountKind: "dedicated-non-admin",
    binding: EVIDENCE_BINDING,
    checks: checks(),
    verifiedAt: 1_800_000_000_000,
    ...overrides,
  };
  const evidenceDigest =
    base.status === "verified"
      ? sshDirectRestrictionEvidenceDigest(
          base as Parameters<typeof sshDirectRestrictionEvidenceDigest>[0],
        )
      : "0".repeat(64);
  return {
    ...base,
    evidenceDigest:
      typeof overrides.evidenceDigest === "string" ? overrides.evidenceDigest : evidenceDigest,
  };
}

function input(overrides: Partial<SshDirectPolicyInput> = {}): SshDirectPolicyInput {
  return {
    route: {
      kind: "ssh",
      host: "win-gw.example.test",
      port: 22222,
      username: "sovrel-mobile-test",
      hostKeyFingerprint: FINGERPRINT,
      mobileProtocolPort: 18443,
    },
    hostKeyAlgorithm: "ssh-ed25519",
    evidence: evidence(),
    maxConnections: 2,
    ...overrides,
  };
}

function policy(
  candidate: SshDirectPolicyInput,
  options: Partial<SshDirectPolicyOptions> = {},
) {
  return createStrictPolicy(candidate, {
    gatewayHttpPort: 8060,
    ...options,
  });
}

function code(error: unknown): string | null {
  return error instanceof SshDirectPolicyError ? error.code : null;
}

test("creates a ready policy only with complete verified restrictions and fixed target", () => {
  const created = policy(input(), { now: 1_800_000_001_000 });
  assert.equal(created.version, "ssh-direct-policy-v1");
  assert.equal(created.descriptor.version, "ssh-direct-route-v1");
  assert.equal(created.descriptor.host, "win-gw.example.test");
  assert.equal(created.descriptor.forward.mode, "direct-tcpip-fixed");
  assert.equal(created.descriptor.forward.destinationHost, "127.0.0.1");
  assert.equal(created.descriptor.mobileProtocolPort, 18443);
  assert.equal(created.descriptor.forward.destinationPort, 18443);
  assert.equal(created.descriptor.forward.maxConnections, 2);
  assert.equal(created.evidence.restrictionsVerified, true);
  assert.deepEqual(created.evidence.binding, EVIDENCE_BINDING);
  assert.equal(JSON.stringify(created).includes("PRIVATE KEY"), false);
});

test("requires an explicit trusted gatewayHttpPort configuration", () => {
  // @ts-expect-error gatewayHttpPort is mandatory trusted configuration.
  void (() => createStrictPolicy(input()));
  const withoutOptions = createStrictPolicy as unknown as (
    candidate: SshDirectPolicyInput,
  ) => ReturnType<typeof createStrictPolicy>;
  assert.throws(
    () => withoutOptions(input()),
    (error) => code(error) === "ssh_route_descriptor_invalid",
  );
  const withoutPort = createStrictPolicy as unknown as (
    candidate: SshDirectPolicyInput,
    options: { now?: number },
  ) => ReturnType<typeof createStrictPolicy>;
  assert.throws(
    () => withoutPort(input(), { now: 1_800_000_001_000 }),
    (error) => code(error) === "ssh_route_descriptor_invalid",
  );
});

test("canonicalizes SHA-256 fingerprints and compares pin and observation together", () => {
  assert.equal(normalizeSshHostKeyFingerprint(FINGERPRINT), FINGERPRINT);
  assert.equal(normalizeSshHostKeyFingerprint(FINGERPRINT.slice(7)), FINGERPRINT);
  assert.equal(
    normalizeSshHostKeyFingerprint(FINGERPRINT_BYTES.toString("hex")),
    FINGERPRINT,
  );
  assert.equal(
    normalizeSshHostKeyFingerprint(
      `${FINGERPRINT_BYTES.toString("base64url")}`,
    ),
    FINGERPRINT,
  );
  assert.equal(
    verifyPinnedSshHostKey(
      { algorithm: "ssh-ed25519", fingerprint: FINGERPRINT },
      { algorithm: "ssh-ed25519", fingerprint: FINGERPRINT },
    ),
    true,
  );
  assert.equal(
    verifyPinnedSshHostKey(
      { algorithm: "ecdsa-sha2-nistp256", fingerprint: FINGERPRINT },
      { algorithm: "ssh-ed25519", fingerprint: FINGERPRINT },
    ),
    false,
  );
  assert.equal(
    verifyPinnedSshHostKey(
      {
        algorithm: "ssh-ed25519",
        fingerprint: normalizeSshHostKeyFingerprint(
          crypto.createHash("sha256").update("other-key").digest("hex"),
        ),
      },
      { algorithm: "ssh-ed25519", fingerprint: FINGERPRINT },
    ),
    false,
  );
});

test("unverified, incomplete or stale-evidence-like policies fail closed", () => {
  assert.equal(
    code(
      (() => {
        try {
          policy(input({ evidence: evidence({ status: "unverified" }) }));
        } catch (error) {
          return error;
        }
        return null;
      })(),
    ),
    "ssh_direct_unverified",
  );

  const incomplete = checks();
  incomplete.fixedGatewayTargetAllowed = false;
  assert.equal(
    code(
      (() => {
        try {
          policy(input({ evidence: evidence({ checks: incomplete }) }));
        } catch (error) {
          return error;
        }
        return null;
      })(),
    ),
    "ssh_restriction_checks_incomplete",
  );

  assert.throws(
    () =>
      policy(
        input({ evidence: evidence({ opensshVersion: "OpenSSH_for_Windows_9.4p2" }) }),
      ),
    (error) => code(error) === "ssh_restriction_evidence_invalid",
  );
  assert.throws(
    () =>
      policy(input(), {
        now: 1_800_000_000_000 - 10 * 60_000,
      }),
    (error) => code(error) === "ssh_restriction_evidence_invalid",
  );
  assert.throws(
    () =>
      policy(
        input({
          evidence: { ...evidence(), evidenceDigest: "not-a-digest" },
        }),
      ),
    (error) => code(error) === "ssh_restriction_evidence_invalid",
  );
});

test("restriction evidence is bound to the exact SSH route and listener port", () => {
  const cases = [
    input({ route: { ...input().route, mobileProtocolPort: 20_000 } }),
    input({ route: { ...input().route, host: "other-gw.example.test" } }),
    input({ route: { ...input().route, port: 22_223 } }),
    input({ route: { ...input().route, username: "sovrel-mobile-other" } }),
  ];
  for (const candidate of cases) {
    assert.throws(
      () => policy(candidate, { now: 1_800_000_001_000 }),
      (error) => code(error) === "ssh_restriction_evidence_invalid",
    );
  }
  assert.throws(
    () =>
      policy(
        input({
          evidence: evidence({
            binding: { ...EVIDENCE_BINDING, mobileProtocolPort: 20_000 },
          }),
        }),
        { now: 1_800_000_001_000 },
      ),
    (error) => code(error) === "ssh_restriction_evidence_invalid",
  );
});

test("rejects privileged principals and injection-shaped route descriptors", () => {
  for (const username of [
    "Administrator",
    "admin",
    "root",
    "bad user",
    "a",
    "sovrel-other",
    "sovrel-mobile",
    "SOVREL-mobile-test",
    "Sovrel-mobile-test",
    "sovrel-Mobile-test",
  ]) {
    assert.throws(
      () =>
        policy(
          input({
            route: { ...input().route, username },
          }),
        ),
      (error) => code(error) === "ssh_account_not_restricted",
    );
  }
  for (const host of [
    "localhost",
    "127.0.0.1",
    "::1",
    "http://win.example",
    "user@win.example",
    "win.example bad",
    "*.example.test",
  ]) {
    assert.throws(
      () =>
        policy(
          input({ route: { ...input().route, host } }),
        ),
      (error) => code(error) === "ssh_route_descriptor_invalid",
    );
  }
  assert.throws(
    () =>
      policy(
        input({ route: { ...input().route, port: 8060 } }),
      ),
    (error) => code(error) === "ssh_route_descriptor_invalid",
  );
  assert.throws(
    () =>
      policy({
        ...input(),
        destinationHost: "0.0.0.0",
      } as unknown as SshDirectPolicyInput),
    (error) => code(error) === "ssh_route_descriptor_invalid",
  );
});

test("rejects unsupported/weak algorithms, MD5 fingerprints and out-of-range limits", () => {
  assert.throws(
    () => policy(input({ hostKeyAlgorithm: "ssh-rsa" })),
    (error) => code(error) === "ssh_host_key_algorithm_unsupported",
  );
  assert.throws(
    () => normalizeSshHostKeyFingerprint("MD5:aa:bb:cc"),
    (error) => code(error) === "ssh_host_key_fingerprint_invalid",
  );
  assert.throws(
    () =>
      policy(
        input({
          route: {
            ...input().route,
            hostKeyFingerprint: "SHA256:short",
          },
        }),
      ),
    (error) => code(error) === "ssh_host_key_fingerprint_invalid",
  );
  for (const maxConnections of [0, 5, 1.5]) {
    assert.throws(
      () => policy(input({ maxConnections })),
      (error) => code(error) === "ssh_route_descriptor_invalid",
    );
  }
});

test("requires a dedicated mobile listener port distinct from HTTP and SSH ports", () => {
  for (const mobileProtocolPort of [1023, 8060, 65_536, 22_222]) {
    assert.throws(
      () =>
        policy(
          input({
            route: { ...input().route, mobileProtocolPort },
          }),
        ),
      (error) => code(error) === "ssh_route_descriptor_invalid",
    );
  }
  assert.throws(
    () =>
      policy(input(), {
        gatewayHttpPort: 18_443,
        now: 1_800_000_001_000,
      }),
    (error) => code(error) === "ssh_route_descriptor_invalid",
  );
  assert.equal(
    policy(input(), {
      gatewayHttpPort: 19_000,
      now: 1_800_000_001_000,
    }).descriptor.forward.destinationPort,
    18_443,
  );
});

test("rejects decoded loopback, link-local and mapped IPv6 gateway targets", () => {
  const denied = [
    "::",
    "::1",
    "fe80::1",
    "febf::1",
    "ff02::1",
    "::ffff:127.0.0.1",
    "0:0:0:0:0:ffff:7f00:1",
    "::ffff:169.254.169.254",
    "0:0:0:0:0:ffff:a9fe:a9fe",
    "::ffff:224.0.0.1",
    "::ffff:255.255.255.255",
    "::127.0.0.1",
    "::169.254.169.254",
  ];
  for (const host of denied) {
    assert.throws(
      () => policy(input({ route: { ...input().route, host } })),
      (error) => code(error) === "ssh_route_descriptor_invalid",
      host,
    );
  }
  for (const host of [
    "2001:4860:4860::8888",
    "2606:4700:4700::1111",
    "::ffff:8.8.8.8",
    "8.8.8.8",
  ]) {
    assert.equal(
      policy(
        input({
          route: { ...input().route, host },
          evidence: evidence({
            binding: { ...EVIDENCE_BINDING, sshEndpointHost: host },
          }),
        }),
        { now: 1_800_000_001_000 },
      ).descriptor.host,
      host,
    );
  }
});

test("only the exact canonical loopback Gateway target is authorized", () => {
  assert.deepEqual(
    assertFixedSshForwardTarget({ host: "127.0.0.1", port: 18443 }, 18_443),
    { host: "127.0.0.1", port: 18443 },
  );
  for (const target of [
    { host: "localhost", port: 18443 },
    { host: "127.0.0.1", port: 18_444 },
    { host: "0.0.0.0", port: 18443 },
    { host: "::1", port: 18443 },
    { host: "192.168.1.2", port: 18443 },
    { host: "127.0.0.1", port: 8060 },
  ]) {
    assert.throws(
      () => assertFixedSshForwardTarget(target, 18_443),
      (error) => code(error) === "ssh_forward_target_rejected",
    );
  }
  assert.throws(
    () => assertFixedSshForwardTarget({ host: "127.0.0.1", port: 8060 }, 8060),
    (error) => code(error) === "ssh_forward_target_rejected",
  );
});
