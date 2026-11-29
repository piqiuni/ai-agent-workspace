import assert from "node:assert/strict";
import test from "node:test";

import {
  consumePairingIntent,
  createPairingIntent,
  describeDevicePairing,
  PAIRING_INTENT_TTL_MS,
} from "../src/devicePairing.js";

test("device pairing reports an explicit blocked state without a pending intent", () => {
  const descriptor = describeDevicePairing("user-blocked", 1_000);

  assert.equal(descriptor.revision, "device-pairing-v1");
  assert.equal(descriptor.readOnly, true);
  assert.equal(descriptor.state, "blocked");
  assert.equal(descriptor.autoAuthorize, false);
  assert.equal(descriptor.authorization.status, "not_granted");
  assert.equal(descriptor.authorization.requiresHumanConfirmation, true);
  assert.equal(descriptor.authorization.grantsSession, false);
  assert.equal(descriptor.authorization.grantsHostAccess, false);
  assert.equal(descriptor.sessionBoundary.currentUserRequired, true);
  assert.equal(descriptor.sessionBoundary.createsSession, false);
  assert.equal(descriptor.sessionBoundary.modifiesCookie, false);
  assert.equal(descriptor.exposure.publicBindCreated, false);
  assert.equal(descriptor.exposure.entrypoint, "none");
  assert.equal(descriptor.pending, null);
  assert.equal(descriptor.blocked?.reason, "no_pending_pairing_intent");
  assert.equal(descriptor.warnings.length, 4);
});

test("device pairing mints a short-lived single-use pending code", () => {
  const now = 10_000;
  const intent = createPairingIntent("user-pending", now);
  assert.ok(intent);
  assert.equal(intent.issuedAt, now);
  assert.equal(intent.expiresAt, now + PAIRING_INTENT_TTL_MS);
  assert.ok(intent.code.length >= 20);

  const descriptor = describeDevicePairing("user-pending", now + 1);
  assert.equal(descriptor.state, "pending_confirmation");
  assert.equal(descriptor.autoAuthorize, false);
  assert.equal(descriptor.authorization.grantsSession, false);
  assert.equal(descriptor.sessionBoundary.createsSession, false);
  assert.equal(descriptor.blocked, null);
  assert.equal(descriptor.pending?.code, intent.code);
  assert.equal(descriptor.pending?.singleUse, true);
  assert.equal(descriptor.pending?.ttlSeconds, 600);
  assert.equal(
    descriptor.pending?.expiresAt - descriptor.pending?.issuedAt,
    PAIRING_INTENT_TTL_MS,
  );

  // Pairing metadata never creates another user's intent.
  const other = describeDevicePairing("user-other", now + 1);
  assert.equal(other.state, "blocked");
});

test("pending pairing codes are consumed at most once and expire", () => {
  const now = 20_000;
  const intent = createPairingIntent("user-single-use", now);
  assert.ok(intent);

  assert.equal(consumePairingIntent("user-single-use", intent.code, now + 1), true);
  assert.equal(consumePairingIntent("user-single-use", intent.code, now + 2), false);
  assert.equal(describeDevicePairing("user-single-use", now + 3).state, "blocked");

  const shortLived = createPairingIntent("user-expiring", now, 1_000);
  assert.ok(shortLived);
  assert.equal(describeDevicePairing("user-expiring", now + 1_000).state, "blocked");
  assert.equal(consumePairingIntent("user-expiring", shortLived.code, now + 1_000), false);
});

test("an unexpired pending intent blocks code churn until it expires", () => {
  const now = 30_000;
  assert.ok(createPairingIntent("user-churn", now, 1_000));
  assert.equal(createPairingIntent("user-churn", now + 500, 1_000), null);

  const replacement = createPairingIntent("user-churn", now + 1_001, 1_000);
  assert.ok(replacement);
  assert.equal(describeDevicePairing("user-churn", now + 1_002).pending?.code, replacement.code);
});
