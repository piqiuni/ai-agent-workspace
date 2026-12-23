import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { SqliteMobileOperationLedger } from "../src/mobile/protocol/sqliteOperationLedger.js";

const USER_ID = "user-ledger-1";
const DEVICE_ID = "dev:v1:11111111-1111-4111-8111-111111111111";

function registration(operationId: string, createdAt: number) {
  return {
    userId: USER_ID,
    deviceId: DEVICE_ID,
    operationId,
    method: "models.chat.send",
    capabilityId: "core.direct-chat",
    methodRevision: 2,
    fingerprint: "a".repeat(64),
    createdAt,
  } as const;
}

test("sqlite ledger keeps live in_progress visible and reconciles crash-interrupted rows to outcome_unknown", async () => {
  const database = new DatabaseSync(":memory:");
  let now = 10_000;
  const createdAt = now;
  const ledger = new SqliteMobileOperationLedger(database);
  const operationId = "11111111-1111-4111-8111-111111111111";
  const identity = { userId: USER_ID, deviceId: DEVICE_ID, operationId };
  try {
    assert.equal((await ledger.begin(registration(operationId, now))).kind, "new");
    assert.equal((await ledger.get(identity, now)).state, "in_progress");

    now += 5_000;
    const restarted = new SqliteMobileOperationLedger(database);
    const stale = await restarted.get(identity, now);
    assert.equal(stale.state, "outcome_unknown");
    assert.equal(stale.safeToResendSameOperationId, false);
    assert.equal(stale.settledAt, createdAt);
    assert.equal(stale.error?.code, "internal_error");

    const replay = await restarted.begin(registration(operationId, now));
    assert.equal(replay.kind, "existing");
    if (replay.kind === "existing") {
      assert.equal(replay.receipt.state, "outcome_unknown");
      assert.equal(replay.receipt.fingerprintMatched, true);
    }
    await assert.rejects(
      ledger.finish({
        ...identity,
        state: "accepted",
        resultRef: { kind: "model_attempt", id: "ma:v1:attempt" },
        settledAt: now + 1,
      }),
      /immutable/,
    );

    const activeId = "22222222-2222-4222-8222-222222222222";
    const activeIdentity = { userId: USER_ID, deviceId: DEVICE_ID, operationId: activeId };
    assert.equal((await restarted.begin(registration(activeId, now))).kind, "new");
    assert.equal((await restarted.get(activeIdentity, now)).state, "in_progress");
    const finished = await restarted.finish({
      ...activeIdentity,
      state: "accepted",
      resultRef: { kind: "model_attempt", id: "ma:v1:active" },
      settledAt: now + 2,
    });
    assert.equal(finished.state, "accepted");
    assert.equal((await restarted.get(activeIdentity, now + 2)).state, "accepted");
  } finally {
    database.close();
  }
});
