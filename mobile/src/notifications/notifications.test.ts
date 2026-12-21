import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_OPAQUE_DEEP_LINK_POLICY,
  openNotificationEntry,
  parseOpaqueDeepLink,
  parsePushEnvelope,
  type NotificationConnectionSnapshot,
  type ResolvePushTarget,
} from "./index";

const DELIVERY = "delivery_AAAAAAAAAAAAAAA1";
const HANDLE = "handle_BBBBBBBBBBBBBBBBBB2";
const ENVELOPE = { v: 1, deliveryId: DELIVERY, targetHandle: HANDLE };
const READY: NotificationConnectionSnapshot = {
  phase: "ready",
  authenticated: true,
  deviceStatus: "active",
};

test("push envelope is exact and rejects any content or action field", () => {
  assert.equal(parsePushEnvelope(ENVELOPE).ok, true);
  for (const extra of [
    { ...ENVELOPE, kind: "approval" },
    { ...ENVELOPE, action: "approve" },
    { ...ENVELOPE, host: "secret-host" },
    { v: 2, deliveryId: DELIVERY, targetHandle: HANDLE },
  ]) {
    assert.deepEqual(parsePushEnvelope(extra), {
      ok: false,
      reason: "invalid_envelope",
    });
  }
});

test("opaque deep links use exact scheme/host allowlists and one handle only", () => {
  assert.deepEqual(parseOpaqueDeepLink(`sovrel://open?h=${HANDLE}`), {
    ok: true,
    targetHandle: HANDLE,
  });
  const universalPolicy = {
    ...DEFAULT_OPAQUE_DEEP_LINK_POLICY,
    allowedUniversalHosts: ["app.sovrel.example"],
  };
  assert.deepEqual(
    parseOpaqueDeepLink(`https://app.sovrel.example/open/${HANDLE}`, universalPolicy),
    { ok: true, targetHandle: HANDLE },
  );
  for (const invalid of [
    `http://app.sovrel.example/open/${HANDLE}`,
    `sovrel://approve?h=${HANDLE}`,
    `sovrel://open?h=${HANDLE}&action=approve`,
    `sovrel://open?token=${HANDLE}`,
    `sovrel://open?h=${HANDLE}#fragment`,
    `other://open?h=${HANDLE}`,
    `https://evil.example/open/${HANDLE}`,
  ]) {
    assert.deepEqual(parseOpaqueDeepLink(invalid, universalPolicy), {
      ok: false,
      reason: "invalid_deep_link",
    });
  }
});

test("tap resolves an opaque handle only on an authenticated ready connection", async () => {
  let calls = 0;
  const resolver: ResolvePushTarget = async (handle) => {
    calls += 1;
    assert.equal(handle, HANDLE);
    return { status: "resolved", target: { kind: "session", id: "session:alpha" } };
  };
  const result = await openNotificationEntry(
    { data: ENVELOPE, deepLink: `sovrel://open?h=${HANDLE}` },
    READY,
    resolver,
  );
  assert.deepEqual(result, {
    kind: "navigate",
    deliveryId: DELIVERY,
    target: { kind: "session", id: "session:alpha" },
  });
  assert.equal(calls, 1);

  for (const connection of [
    { phase: "offline", authenticated: false, deviceStatus: "active" },
    { phase: "ready", authenticated: false, deviceStatus: "active" },
    { phase: "ready", authenticated: true, deviceStatus: "revoked" },
  ] satisfies NotificationConnectionSnapshot[]) {
    const blocked = await openNotificationEntry({ data: ENVELOPE }, connection, resolver);
    assert.equal(blocked.kind, "needs_authentication");
  }
  assert.equal(calls, 1);
});

test("expired, unavailable, mismatched or exceptional targets fall back without mutation", async () => {
  const cases: Array<[ResolvePushTarget, string]> = [
    [async () => ({ status: "expired" }), "target_expired"],
    [async () => ({ status: "not_found" }), "target_not_found"],
    [async () => ({ status: "unavailable" }), "target_unavailable"],
    [
      async () => {
        throw new Error("secret upstream detail");
      },
      "resolver_failed",
    ],
  ];
  for (const [resolver, reason] of cases) {
    const result = await openNotificationEntry({ data: ENVELOPE }, READY, resolver);
    assert.equal(result.kind, "fallback_inbox");
    if (result.kind === "fallback_inbox") assert.equal(result.reason, reason);
  }

  let called = false;
  const mismatch = await openNotificationEntry(
    {
      data: ENVELOPE,
      deepLink: "sovrel://open?h=handle_CCCCCCCCCCCCCCCCCC3",
    },
    READY,
    async () => {
      called = true;
      return { status: "not_found" };
    },
  );
  assert.equal(mismatch.kind, "fallback_inbox");
  if (mismatch.kind === "fallback_inbox") assert.equal(mismatch.reason, "deep_link_mismatch");
  assert.equal(called, false);

  const extra = await openNotificationEntry(
    { data: { ...ENVELOPE, action: "approve" } },
    READY,
    async () => {
      called = true;
      return { status: "not_found" };
    },
  );
  assert.equal(extra.kind, "fallback_inbox");
  assert.equal(called, false);
});
