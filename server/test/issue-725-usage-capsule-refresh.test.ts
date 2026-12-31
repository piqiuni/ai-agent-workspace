import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { listenOnEphemeralPort } from "./ephemeral-port.js";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-issue-725-"));
const dataDir = path.join(tempRoot, "hub-data");
const codexHome = path.join(tempRoot, "codex");
const claudeHome = path.join(tempRoot, "claude");
const agyBrain = path.join(tempRoot, "agy-brain");
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(path.join(codexHome, "sessions", "2026", "12", "31"), { recursive: true });
fs.mkdirSync(path.join(claudeHome, "projects"), { recursive: true });
fs.mkdirSync(agyBrain, { recursive: true });

process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "issue-725-test-secret";
process.env.ANTIGRAVITY_BRAIN_DIR = agyBrain;

const dbMod = await import("../src/db.js");
const authMod = await import("../src/auth.js");
const { createUsageRouter } = await import("../src/routes/usage.js");
const { buildUsageOverviewAsync } = await import("../src/usage/aggregation.js");
const { notifySessionUsageChanged, syncUsageForUser } = await import("../src/usage/sync.js");

const user = dbMod.createUser({
  id: "user-725",
  username: "usage-725",
  passwordHash: authMod.hashPassword("pass-725"),
  role: "member",
});
const token = authMod.createSessionToken(user.id);
const host = dbMod.insertHost(user.id, "host-725-local", {
  name: "Local 725",
  kind: "local",
  codexHome,
  claudeHome,
  enabled: true,
});

function writeAgyTurn(fullPath: string, timestamp: string, inputTokens: number, outputTokens: number): void {
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  const line = `${JSON.stringify({
    type: "PLANNER_RESPONSE",
    timestamp,
    model: "gemini-2.5-pro",
    input_tokens: inputTokens,
    output_tokens: outputTokens,
  })}\n`;
  fs.appendFileSync(fullPath, line);
}

test("#725: includeQuotas=0 skips quota probes, notifySessionUsageChanged invalidates SWR cache, and dirty preserves incremental cursors", async (t) => {
  t.after(() => {
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      /* SQLite file handle may remain open on Windows until process exit */
    }
  });

  const convId = "72500000-1111-2222-3333-444444444444";
  const fullPath = path.join(agyBrain, convId, ".system_generated", "logs", "transcript_full.jsonl");
  const nowMs = Date.parse("2027-01-01T02:00:00.000Z");
  writeAgyTurn(fullPath, "2027-01-01T01:00:00.000Z", 500, 100);

  const app = express();
  app.use(express.json());
  app.use(
    "/api/usage",
    createUsageRouter({
      now: () => nowMs,
      syncDeps: {
        now: () => nowMs,
        listAcpSessions: () => [],
        probeAgyQuota: async () => [],
      },
    }),
  );
  const { server, port } = await listenOnEphemeralPort(() => createServer(app));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const headers = { Cookie: `ch_session=${token}` };
  const baseUrl = `http://127.0.0.1:${port}/api/usage`;

  // Initial incremental sync populates ledger and cursors
  const initialSync = await syncUsageForUser(
    user.id,
    {},
    { now: () => nowMs, listAcpSessions: () => [], probeAgyQuota: async () => [] },
  );
  assert.equal(initialSync.syncedHosts, 1);
  assert.ok(initialSync.updatedSessions >= 1);

  // Fast includeQuotas=0 overview returns totals with empty quota arrays
  const liteOverviewRes = await fetch(
    `${baseUrl}/overview?range=today&includeQuotas=0&tzOffsetMinutes=480&tzName=Asia%2FShanghai`,
    { headers },
  );
  assert.equal(liteOverviewRes.status, 200);
  const liteOverview = (await liteOverviewRes.json()) as {
    totals: { inputTokens: number; outputTokens: number; totalTokens: number };
    quotas: unknown[];
    subscriptionWindows: unknown[];
  };
  assert.equal(liteOverview.totals.inputTokens, 500);
  assert.equal(liteOverview.totals.outputTokens, 100);
  assert.deepEqual(liteOverview.quotas, []);
  assert.deepEqual(liteOverview.subscriptionWindows, []);

  // Direct buildUsageOverviewAsync with includeQuotas: false also omits quotas
  const directLite = await buildUsageOverviewAsync(
    user.id,
    { range: "today", includeQuotas: false, timezone: { offsetMinutes: 480, tzName: "Asia/Shanghai" } },
    nowMs,
  );
  assert.deepEqual(directLite.quotas, []);
  assert.deepEqual(directLite.subscriptionWindows, []);
  assert.equal(directLite.totals.totalTokens, 600);

  // Append a new turn and call notifySessionUsageChanged — must invalidate SWR cache immediately
  writeAgyTurn(fullPath, "2027-01-01T01:30:00.000Z", 300, 50);
  await notifySessionUsageChanged({
    userId: user.id,
    hostId: host.id,
    provider: "agy",
    sessionId: `agy:${convId}`,
  });

  const refreshedRes = await fetch(
    `${baseUrl}/overview?range=today&includeQuotas=0&tzOffsetMinutes=480&tzName=Asia%2FShanghai`,
    { headers },
  );
  assert.equal(refreshedRes.status, 200);
  const refreshed = (await refreshedRes.json()) as {
    totals: { inputTokens: number; outputTokens: number; totalTokens: number };
  };
  assert.equal(refreshed.totals.inputTokens, 800, "SWR cache should be invalidated by notifySessionUsageChanged");
  assert.equal(refreshed.totals.outputTokens, 150);

  // Ensure a follow-up sync without force keeps incremental cursors (skips unchanged files)
  const unchangedConvId = "72500000-aaaa-bbbb-cccc-dddddddddddd";
  const unchangedPath = path.join(agyBrain, unchangedConvId, ".system_generated", "logs", "transcript_full.jsonl");
  writeAgyTurn(unchangedPath, "2027-01-01T01:40:00.000Z", 100, 20);
  await syncUsageForUser(
    user.id,
    {},
    { now: () => nowMs, listAcpSessions: () => [], probeAgyQuota: async () => [] },
  );

  // Mark dirty via notifySessionUsageChanged without changing unchangedPath
  writeAgyTurn(fullPath, "2027-01-01T01:50:00.000Z", 10, 5);
  await notifySessionUsageChanged({
    userId: user.id,
    hostId: host.id,
    provider: "agy",
    sessionId: `agy:${convId}`,
  });
  const incrementalSync = await syncUsageForUser(
    user.id,
    {},
    { now: () => nowMs, listAcpSessions: () => [], probeAgyQuota: async () => [] },
  );
  assert.ok(
    incrementalSync.skippedUnchanged >= 1,
    `expected dirty sync without force to keep incremental cursors, got skippedUnchanged=${incrementalSync.skippedUnchanged}`,
  );
});
