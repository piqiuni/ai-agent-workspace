import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { shouldForceRemoteAgyStatusRefresh } from "../src/routes/remoteAgySse.js";
import { evaluateRemoteAgyRuntimeActivity } from "../src/sessions/remoteAgySessions.js";

test("v0.1.85: evaluateRemoteAgyRuntimeActivity suppresses Hub own growth during active/grace window and keeps post-grace unchanged poll idle", () => {
  const t0 = 1_700_000_000_000;
  const duringGrace = evaluateRemoteAgyRuntimeActivity({
    fileMtimeMs: t0 - 1_000,
    fileSize: 2048,
    hasOpenTurn: true,
    serverNowMs: t0,
    previous: { size: 1024, mtimeMs: t0 - 5_000, lastGrowthAt: t0 - 4_000 },
    hubOwnedOrGrace: true,
    now: t0,
  });
  assert.equal(duringGrace.status, "idle");
  assert.equal(duringGrace.externalBusy, false);
  assert.equal(duringGrace.liveOwner, null);
  assert.equal(duringGrace.externalActivity, null);
  assert.deepEqual(duringGrace.nextObserved, {
    size: 2048,
    mtimeMs: t0 - 1_000,
    lastGrowthAt: null,
  });

  // Once the grace window expires, an unchanged transcript stays idle.
  const afterGrace = evaluateRemoteAgyRuntimeActivity({
    fileMtimeMs: t0 - 1_000,
    fileSize: 2048,
    hasOpenTurn: false,
    serverNowMs: t0 + 15_000,
    previous: duringGrace.nextObserved,
    hubOwnedOrGrace: false,
    now: t0 + 15_000,
  });
  assert.equal(afterGrace.status, "idle");
  assert.equal(afterGrace.externalBusy, false);
  assert.equal(afterGrace.liveOwner, null);
});

test("v0.1.85: shouldForceRemoteAgyStatusRefresh bypasses stat-only gate when running/externalBusy lease expires", () => {
  const now = 1_700_000_000_000;
  assert.equal(
    shouldForceRemoteAgyStatusRefresh({
      status: "idle",
      externalBusy: false,
      externalExpiresAt: null,
      now,
    }),
    false,
  );
  assert.equal(
    shouldForceRemoteAgyStatusRefresh({
      status: "running",
      externalBusy: true,
      externalExpiresAt: now + 5_000,
      now,
    }),
    false,
  );
  assert.equal(
    shouldForceRemoteAgyStatusRefresh({
      status: "running",
      externalBusy: true,
      externalExpiresAt: now,
      now,
    }),
    true,
  );
  assert.equal(
    shouldForceRemoteAgyStatusRefresh({
      status: "running",
      externalBusy: false,
      externalExpiresAt: null,
      now,
    }),
    true,
  );
});

test("v0.1.85: ACP startAcpPrompt marks Hub turn active on start and clears it on settle/error", () => {
  const src = fs.readFileSync(path.resolve("server/src/providers/acp/session.ts"), "utf8");
  const startFn = src.slice(src.indexOf("export async function startAcpPrompt"));
  assert.match(startFn, /setLocalAgyHubTurnActive\(state\.acpSessionId,\s*true\)/);
  const falseCalls = startFn.match(/setLocalAgyHubTurnActive\(state\.acpSessionId,\s*false\)/g) ?? [];
  assert.ok(falseCalls.length >= 2, `Expected >=2 false calls in startAcpPrompt, got ${falseCalls.length}`);
});
