import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import test from "node:test";
import {
  P2P_ROLLOUT_POLICY_MAX_TTL_MS,
  P2P_ROLLOUT_POLICY_VERSION,
  P2P_ROLLOUT_POLICY_WIRE_VERSION,
  P2pRolloutPolicyError,
  P2pRolloutPolicyStore,
  cohortBucketFromHash,
  computeCohortHashHex,
  evaluateP2pRolloutPolicy,
  parseP2pRolloutPolicyJson,
  signP2pRolloutPolicy,
  verifyP2pRolloutPolicy,
  type P2pRolloutEvaluationTarget,
  type P2pRolloutPolicyBody,
  type P2pRolloutQualityPolicy,
} from "../src/p2p/rolloutPolicy.js";

const NOW = 1_800_000_000_000;
const SALT = "0123456789abcdef0123456789abcdef";

function makeKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  const rawPublicKey = new Uint8Array(spki.subarray(spki.length - 32));
  return { publicKey, privateKey, rawPublicKey };
}

function makeQualityPolicy(policyRevision = 1, killGeneration = 0): P2pRolloutQualityPolicy {
  return {
    v: 1,
    policyVersion: "p2p-quality-policy-v1",
    policyRevision,
    killGeneration,
    minRelayValidSamples: 5,
    minDirectValidSamples: 5,
    windowDurationMs: 5_000,
    minRttImprovementBps: 2_000,
    minThroughputGainBps: 2_000,
    maxP95RegressionBps: 500,
    maxFailureRatioBps: 500,
    consecutivePassWindows: 3,
    consecutiveDegradeWindows: 3,
    retryCooldownMs: 30_000,
  };
}

type BodyOverrides = Partial<
  Omit<P2pRolloutPolicyBody, "qualityPolicy" | "minAppVersion" | "allowedCohortHashes">
> & {
  readonly qualityPolicy?: P2pRolloutQualityPolicy | undefined;
  readonly minAppVersion?: string | undefined;
  readonly allowedCohortHashes?: readonly string[] | undefined;
};

function makeBody(overrides: BodyOverrides = {}): P2pRolloutPolicyBody {
  const policyRevision = overrides.policyRevision ?? 1;
  const killGeneration = overrides.killGeneration ?? 0;
  const hasQualityOverride = Object.prototype.hasOwnProperty.call(overrides, "qualityPolicy");
  const qualityPolicy = hasQualityOverride
    ? overrides.qualityPolicy
    : makeQualityPolicy(policyRevision, killGeneration);
  const { qualityPolicy: _q, minAppVersion: _m, allowedCohortHashes: _a, ...rest } = overrides;
  const minAppVersion = Object.prototype.hasOwnProperty.call(overrides, "minAppVersion")
    ? overrides.minAppVersion
    : "1.2.0";
  return {
    policyRevision,
    killGeneration,
    enabled: true,
    remoteDisabled: false,
    issuedAt: NOW - 1_000,
    expiresAt: NOW + 60 * 60 * 1_000,
    supportedProtocolVersions: ["mobile-protocol-v1"],
    rolloutPercent: 100,
    cohortSalt: SALT,
    allowedPlatforms: ["ios", "android"],
    disabledPlatforms: [],
    disabledAppVersions: [],
    disabledNetworkClasses: [],
    disabledCohortHashes: [],
    ...rest,
    ...(minAppVersion === undefined ? {} : { minAppVersion }),
    ...(overrides.allowedCohortHashes === undefined
      ? {}
      : { allowedCohortHashes: overrides.allowedCohortHashes }),
    ...(qualityPolicy === undefined ? {} : { qualityPolicy }),
  };
}

function makeTarget(
  overrides: Partial<P2pRolloutEvaluationTarget> = {},
): P2pRolloutEvaluationTarget {
  return {
    platform: "android",
    appVersion: "1.2.3",
    protocolVersion: "mobile-protocol-v1",
    networkClass: "wifi",
    cohortHash: computeCohortHashHex(SALT, "device-seed-alpha"),
    deviceRevoked: false,
    leaseValid: true,
    protocolCompatible: true,
    ...overrides,
  };
}

test("Ed25519 signing verifies with KeyObject and raw 32-byte Uint8Array public key", () => {
  const kp = makeKeyPair();
  const envelope = signP2pRolloutPolicy(makeBody(), {
    signerKeyEpoch: 7,
    privateKey: kp.privateKey,
  });
  assert.equal(envelope.v, P2P_ROLLOUT_POLICY_WIRE_VERSION);
  assert.equal(envelope.policyVersion, P2P_ROLLOUT_POLICY_VERSION);
  assert.equal(envelope.authContext.signerKeyEpoch, 7);
  assert.match(envelope.authContext.signature, /^[0-9a-f]{128}$/);

  const resKeyObj = verifyP2pRolloutPolicy(envelope, new Map([[7, kp.publicKey]]));
  assert.equal(resKeyObj.ok, true);

  const resRaw = verifyP2pRolloutPolicy(envelope, new Map([[7, kp.rawPublicKey]]));
  assert.equal(resRaw.ok, true);

  // Unknown epoch fails closed
  const resUnknown = verifyP2pRolloutPolicy(envelope, new Map([[8, kp.publicKey]]));
  assert.deepEqual(resUnknown, { ok: false, reason: "signer_unknown" });

  // Tampered body fails closed
  const tamperedBody = { ...envelope, body: { ...envelope.body, rolloutPercent: 50 } };
  assert.deepEqual(verifyP2pRolloutPolicy(tamperedBody, new Map([[7, kp.publicKey]])), {
    ok: false,
    reason: "signature_invalid",
  });

  // Tampered signature fails closed
  const flipped = envelope.authContext.signature.startsWith("0") ? "1" : "0";
  const tamperedSig = {
    ...envelope,
    authContext: { ...envelope.authContext, signature: flipped + envelope.authContext.signature.slice(1) },
  };
  assert.deepEqual(verifyP2pRolloutPolicy(tamperedSig, new Map([[7, kp.publicKey]])), {
    ok: false,
    reason: "signature_invalid",
  });
});

test("fail-closed on missing, expired, future-dated, malformed, duplicate JSON key, and bad versions", () => {
  const kp = makeKeyPair();
  const keys = new Map([[1, kp.publicKey]]);
  const target = makeTarget();

  assert.equal(
    evaluateP2pRolloutPolicy({ envelope: null, target, nowMs: NOW, trustedPublicKeys: keys }).reason,
    "policy_missing",
  );
  assert.equal(
    evaluateP2pRolloutPolicy({ envelope: undefined, target, nowMs: NOW, trustedPublicKeys: keys }).reason,
    "policy_missing",
  );
  assert.equal(
    evaluateP2pRolloutPolicy({ envelope: { bad: true }, target, nowMs: NOW, trustedPublicKeys: keys }).reason,
    "policy_malformed",
  );

  const signed = signP2pRolloutPolicy(makeBody(), { signerKeyEpoch: 1, privateKey: kp.privateKey });
  assert.equal(
    evaluateP2pRolloutPolicy({
      envelope: { ...signed, v: 2 },
      target,
      nowMs: NOW,
      trustedPublicKeys: keys,
    }).reason,
    "policy_version_unsupported",
  );
  assert.equal(
    evaluateP2pRolloutPolicy({
      envelope: { ...signed, policyVersion: "p2p-rollout-policy-v2" },
      target,
      nowMs: NOW,
      trustedPublicKeys: keys,
    }).reason,
    "policy_version_unsupported",
  );
  assert.equal(
    evaluateP2pRolloutPolicy({
      envelope: { ...signed, authContext: { ...signed.authContext, algorithm: "rsa" } },
      target,
      nowMs: NOW,
      trustedPublicKeys: keys,
    }).reason,
    "policy_version_unsupported",
  );
  assert.equal(
    evaluateP2pRolloutPolicy({
      envelope: signed,
      target,
      nowMs: signed.body.issuedAt - 1,
      trustedPublicKeys: keys,
    }).reason,
    "policy_future_dated",
  );
  assert.equal(
    evaluateP2pRolloutPolicy({
      envelope: signed,
      target,
      nowMs: signed.body.expiresAt,
      trustedPublicKeys: keys,
    }).reason,
    "policy_expired",
  );

  // TTL > 24h rejected
  assert.throws(
    () =>
      signP2pRolloutPolicy(
        makeBody({ expiresAt: NOW + P2P_ROLLOUT_POLICY_MAX_TTL_MS + 10_000 }),
        { signerKeyEpoch: 1, privateKey: kp.privateKey },
      ),
    (err: unknown) => err instanceof P2pRolloutPolicyError && err.code === "policy_malformed",
  );

  // Embedded qualityPolicy validation: mismatched rev/kill or both thresholds 0
  assert.throws(() =>
    signP2pRolloutPolicy(
      makeBody({ qualityPolicy: makeQualityPolicy(99, 0) }),
      { signerKeyEpoch: 1, privateKey: kp.privateKey },
    ),
  );
  assert.throws(() =>
    signP2pRolloutPolicy(
      makeBody({
        qualityPolicy: { ...makeQualityPolicy(1, 0), minRttImprovementBps: 0, minThroughputGainBps: 0 },
      }),
      { signerKeyEpoch: 1, privateKey: kp.privateKey },
    ),
  );

  // Duplicate JSON key and __proto__ rejected by parseP2pRolloutPolicyJson
  const jsonText = JSON.stringify(signed);
  assert.equal(parseP2pRolloutPolicyJson(jsonText).body.policyRevision, 1);
  assert.throws(() => parseP2pRolloutPolicyJson(jsonText.replace('"v":1', '"v":1,"v":1')));
  assert.throws(() => parseP2pRolloutPolicyJson(jsonText.replace('"v":1', '"__proto__":{},"v":1')));
});

test("rollout scoping enforces platform, appVersion, networkClass, rolloutPercent, and cohort allow/deny lists", () => {
  const kp = makeKeyPair();
  const keys = new Map([[1, kp.publicKey]]);
  const seed = "device-canary-seed";
  const cohortHash = computeCohortHashHex(SALT, seed);
  const bucket = cohortBucketFromHash(cohortHash);
  const expectedCohort = createHash("sha256")
    .update("sovrel-p2p-cohort-v1\0", "utf8")
    .update(SALT, "utf8")
    .update("\0", "utf8")
    .update(seed, "utf8")
    .digest("hex");
  assert.equal(cohortHash, expectedCohort);

  const allow = (bodyOverrides: BodyOverrides, targetOverrides: Partial<P2pRolloutEvaluationTarget> = {}) => {
    const envelope = signP2pRolloutPolicy(makeBody(bodyOverrides), {
      signerKeyEpoch: 1,
      privateKey: kp.privateKey,
    });
    return evaluateP2pRolloutPolicy({
      envelope,
      target: makeTarget({ cohortHash, ...targetOverrides }),
      nowMs: NOW,
      trustedPublicKeys: keys,
    });
  };

  assert.equal(allow({ allowedPlatforms: ["ios"] }, { platform: "android" }).reason, "platform_not_allowed");
  assert.equal(allow({ disabledPlatforms: ["android"] }, { platform: "android" }).reason, "platform_disabled");
  assert.equal(allow({ minAppVersion: "1.3.0" }, { appVersion: "1.2.9" }).reason, "app_version_below_min");
  assert.equal(allow({ disabledAppVersions: ["1.2.3"] }, { appVersion: "1.2.3" }).reason, "app_version_disabled");
  assert.equal(allow({ disabledNetworkClasses: ["cellular"] }, { networkClass: "cellular" }).reason, "network_class_disabled");
  assert.equal(allow({ supportedProtocolVersions: ["mobile-protocol-v2"] }).reason, "protocol_incompatible");

  // Bucket boundary check
  assert.equal(allow({ rolloutPercent: bucket }).reason, "outside_rollout_percent");
  assert.equal(allow({ rolloutPercent: bucket + 1 }).enabled, true);

  // Explicit allowlist overrides 0% rollout, but disabledCohortHashes always wins
  assert.equal(allow({ rolloutPercent: 0, allowedCohortHashes: [cohortHash] }).enabled, true);
  assert.equal(
    allow({ rolloutPercent: 100, allowedCohortHashes: [cohortHash], disabledCohortHashes: [cohortHash] }).reason,
    "cohort_disabled",
  );

  // Non-qualityPolicy optional body still passes pure rollout evaluation
  assert.equal(allow({ qualityPolicy: undefined }).enabled, true);
  assert.equal(allow({ remoteDisabled: true }).reason, "remote_disabled");
  assert.equal(allow({ enabled: false }).reason, "policy_disabled");
});

test("non-bypass invariant blocks revoked device, invalid lease, and incompatible protocol even at 100% allowlist", () => {
  const kp = makeKeyPair();
  const keys = new Map([[1, kp.publicKey]]);
  const cohortHash = computeCohortHashHex(SALT, "vip-device");
  const envelope = signP2pRolloutPolicy(
    makeBody({ rolloutPercent: 100, allowedCohortHashes: [cohortHash] }),
    { signerKeyEpoch: 1, privateKey: kp.privateKey },
  );

  assert.equal(
    evaluateP2pRolloutPolicy({
      envelope,
      target: makeTarget({ cohortHash, deviceRevoked: true }),
      nowMs: NOW,
      trustedPublicKeys: keys,
    }).reason,
    "device_revoked",
  );
  assert.equal(
    evaluateP2pRolloutPolicy({
      envelope,
      target: makeTarget({ cohortHash, leaseValid: false }),
      nowMs: NOW,
      trustedPublicKeys: keys,
    }).reason,
    "lease_invalid",
  );
  assert.equal(
    evaluateP2pRolloutPolicy({
      envelope,
      target: makeTarget({ cohortHash, protocolCompatible: false }),
      nowMs: NOW,
      trustedPublicKeys: keys,
    }).reason,
    "protocol_incompatible",
  );
});

test("evaluateP2pRolloutPolicy rejects stale killGeneration and policyRevision", () => {
  const kp = makeKeyPair();
  const keys = new Map([[1, kp.publicKey]]);
  const env = signP2pRolloutPolicy(makeBody({ policyRevision: 5, killGeneration: 2 }), {
    signerKeyEpoch: 1,
    privateKey: kp.privateKey,
  });

  assert.equal(
    evaluateP2pRolloutPolicy({
      envelope: env,
      target: makeTarget(),
      nowMs: NOW,
      trustedPublicKeys: keys,
      highestKillGeneration: 3,
    }).reason,
    "kill_generation_stale",
  );
  assert.equal(
    evaluateP2pRolloutPolicy({
      envelope: env,
      target: makeTarget(),
      nowMs: NOW,
      trustedPublicKeys: keys,
      highestKillGeneration: 2,
      expectedPolicyRevision: 6,
    }).reason,
    "policy_revision_stale",
  );
});

test("P2pRolloutPolicyStore enforces monotonicity, emergencyDisable, scoped disable, and rollback", () => {
  const kp = makeKeyPair();
  const signer = { signerKeyEpoch: 1, privateKey: kp.privateKey };
  const store = new P2pRolloutPolicyStore({ maxHistory: 4 });
  assert.equal(store.getCurrent(), null);

  const v1 = store.publish(makeBody({ policyRevision: 1, killGeneration: 0, rolloutPercent: 10 }), signer);
  assert.equal(v1.body.policyRevision, 1);

  const v2 = store.publish(makeBody({ policyRevision: 2, killGeneration: 0, rolloutPercent: 50 }), signer);
  assert.equal(v2.body.rolloutPercent, 50);

  // Reject equal/lower policyRevision or lower killGeneration
  assert.throws(
    () => store.publish(makeBody({ policyRevision: 2, killGeneration: 0 }), signer),
    (err: unknown) => err instanceof P2pRolloutPolicyError && err.code === "policy_revision_stale",
  );

  // Emergency global disable increments both killGeneration and policyRevision
  const killed = store.emergencyDisable({ nowMs: NOW }, signer);
  assert.equal(killed.body.killGeneration, 1);
  assert.equal(killed.body.policyRevision, 3);
  assert.equal(killed.body.enabled, false);
  assert.equal(killed.body.remoteDisabled, true);

  assert.throws(
    () => store.publish(makeBody({ policyRevision: 4, killGeneration: 0 }), signer),
    (err: unknown) => err instanceof P2pRolloutPolicyError && err.code === "kill_generation_stale",
  );

  // Rollback wraps v1 body with NEW strictly higher policyRevision and killGeneration >= current
  const rolledBack = store.rollbackToPrevious(signer, NOW + 1_000, 2);
  assert.equal(rolledBack.body.policyRevision, 4);
  assert.equal(rolledBack.body.killGeneration, 1);
  assert.equal(rolledBack.body.rolloutPercent, 10);
  assert.equal(rolledBack.body.enabled, true);
  assert.equal(rolledBack.body.remoteDisabled, false);
  assert.equal(rolledBack.body.qualityPolicy?.policyRevision, 4);
  assert.equal(rolledBack.body.qualityPolicy?.killGeneration, 1);

  // Scoped disable preserves qualityPolicy & allowed platforms while disabling android
  const scoped = store.emergencyDisable(
    { nowMs: NOW + 2_000, remoteDisabled: false, disabledPlatforms: ["android"] },
    signer,
  );
  assert.equal(scoped.body.killGeneration, 2);
  assert.equal(scoped.body.policyRevision, 5);
  assert.equal(scoped.body.remoteDisabled, false);
  assert.deepEqual(scoped.body.disabledPlatforms, ["android"]);
  assert.equal(scoped.body.qualityPolicy?.policyRevision, 5);
  assert.equal(scoped.body.qualityPolicy?.killGeneration, 2);

  // Bounded history respected
  assert.equal(store.getHistory().length, 4);
});

test("regression: extensions reject control chars, invalid JSON escapes wrap cleanly, empty rollback and non-positive ttlMs fail cleanly", () => {
  const kp = makeKeyPair();
  const signer = { signerKeyEpoch: 1, privateKey: kp.privateKey };

  // Control chars in qualityPolicy.extensions must match @sovrel/p2p-transport parity
  for (const badValue of ["line1\nline2", "null\x00byte", "del\x7fchar"]) {
    assert.throws(
      () =>
        signP2pRolloutPolicy(
          makeBody({
            qualityPolicy: { ...makeQualityPolicy(1, 0), extensions: { "a.key": badValue } },
          }),
          signer,
        ),
      (err: unknown) => err instanceof P2pRolloutPolicyError && err.code === "policy_malformed",
    );
  }

  // Invalid string escape in JSON wraps SyntaxError as P2pRolloutPolicyError("policy_malformed")
  assert.throws(
    () => parseP2pRolloutPolicyJson('{"\\x":1}'),
    (err: unknown) => err instanceof P2pRolloutPolicyError && err.code === "policy_malformed",
  );

  // Empty store rollbackToPrevious throws policy_missing (not policy_malformed)
  const emptyStore = new P2pRolloutPolicyStore();
  assert.throws(
    () => emptyStore.rollbackToPrevious(signer, NOW),
    (err: unknown) => err instanceof P2pRolloutPolicyError && err.code === "policy_missing",
  );

  // Non-positive ttlMs in emergencyDisable throws policy_malformed instead of clamping to 1ms
  for (const badTtl of [0, -1]) {
    assert.throws(
      () => emptyStore.emergencyDisable({ nowMs: NOW, ttlMs: badTtl }, signer),
      (err: unknown) => err instanceof P2pRolloutPolicyError && err.code === "policy_malformed",
    );
  }
});
