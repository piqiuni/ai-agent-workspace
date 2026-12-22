import assert from "node:assert/strict";
import test from "node:test";
import type { JoinDenyReason } from "../src/control/types.js";
import { toRelayJoinDecision } from "../src/ops/publicService.js";

test("public join authorization maps allowed decisions and transient denials", () => {
  assert.deepEqual(toRelayJoinDecision({ allowed: true }), { allowed: true });
  assert.deepEqual(
    toRelayJoinDecision({ allowed: false, reason: "rate_limited", retryAfterMs: 1_000 }),
    { allowed: false, outcome: "unavailable" },
  );
  assert.deepEqual(
    toRelayJoinDecision({ allowed: false, reason: "internal_error" }),
    { allowed: false, outcome: "unavailable" },
  );
});

test("public join authorization maps every other denial to invalid_credential", () => {
  const reasons: readonly (JoinDenyReason | undefined)[] = [
    "invalid_request",
    "unknown_route",
    "account_inactive",
    "route_inactive",
    "device_inactive",
    "credential_invalid",
    "credential_expired",
    "credential_reused",
    "credential_revoked",
    undefined,
  ];

  for (const reason of reasons) {
    assert.deepEqual(
      toRelayJoinDecision(reason === undefined ? { allowed: false } : { allowed: false, reason }),
      { allowed: false, outcome: "invalid_credential" },
    );
  }
});
