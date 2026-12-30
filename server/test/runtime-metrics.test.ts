import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { setTimeout as delay } from "node:timers/promises";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-runtime-metrics-678-"));
process.env.CODEX_HUB_DATA = tmpRoot;
process.env.CODEX_HUB_SECRET = "runtime-metrics-678-secret";

const dbMod = await import("../src/db.js");
const authMod = await import("../src/auth.js");
const {
  getRuntimeMetricsSnapshot,
  resetRuntimeMetricsForTest,
  runtimeMetricsMiddleware,
  startRuntimeMetrics,
  stopRuntimeMetrics,
  trackSseStream,
} = await import("../src/runtimeMetrics.js");

const admin = dbMod.createUser({ id: "u-rm-admin", username: "rm_admin", passwordHash: authMod.hashPassword("pw-1"), role: "admin" });
const member = dbMod.createUser({ id: "u-rm-member", username: "rm_member", passwordHash: authMod.hashPassword("pw-1"), role: "member" });

test.after(() => {
  stopRuntimeMetrics();
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

test("#678 runtimeMetrics logs redacted slow_request JSON, rate limits bursts, tracks SSE, and enforces admin auth", async () => {
  resetRuntimeMetricsForTest();
  startRuntimeMetrics();
  const logs: Array<Record<string, unknown>> = [];
  let fakeNow = 1_000_000;

  const app = express();
  app.use((req, _res, next) => {
    const out: Record<string, string> = {};
    for (const part of String(req.headers.cookie ?? "").split(";")) {
      const idx = part.indexOf("=");
      if (idx > 0) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
    (req as express.Request & { cookies: Record<string, string> }).cookies = out;
    next();
  });
  app.use(
    "/api",
    runtimeMetricsMiddleware({
      thresholdMs: 25,
      logFn: (entry) => logs.push(entry),
      now: () => fakeNow,
      rateLimitMs: 5_000,
    }),
  );
  app.get("/api/items/:id", async (_req, res) => {
    await delay(40);
    res.json({ ok: true });
  });
  app.get("/api/stream", async (_req, res) => {
    res.setHeader("content-type", "text/event-stream");
    res.write(": ok\n\n");
    await delay(40);
    res.end();
  });
  app.get("/api/diagnostics/runtime", authMod.requireAdmin, (_req, res) => {
    res.json({ ok: true, runtime: getRuntimeMetricsSnapshot(25) });
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const adminCookie = `ch_session=${authMod.createSessionToken(admin.id)}`;
    const memberCookie = `ch_session=${authMod.createSessionToken(member.id)}`;

    // 2 slow requests inside rate-limit window -> 1 logged; secret query/param never appear
    await fetch(`${baseUrl}/api/items/super-secret-id?token=canary-secret-token`);
    await fetch(`${baseUrl}/api/items/another-secret?password=xyz`);
    assert.equal(logs.length, 1);
    const dumped = JSON.stringify(logs[0]);
    assert.equal(dumped.includes("canary-secret-token"), false);
    assert.equal(dumped.includes("super-secret-id"), false);
    assert.equal(logs[0]?.route, "/api/items/:id");

    // After rate limit window, suppressedCount is reported
    fakeNow += 6_000;
    await fetch(`${baseUrl}/api/items/third`);
    assert.equal(logs.length, 2);
    assert.equal(logs[1]?.suppressedCount, 1);

    // Intentionally long-lived SSE streams are excluded from slow_request logs
    await fetch(`${baseUrl}/api/stream`);
    assert.equal(logs.length, 2);
    assert.equal(getRuntimeMetricsSnapshot(25).slowRequestsTotal, 3);

    // SSE stream tracker is idempotent
    const releaseA = trackSseStream();
    assert.equal(getRuntimeMetricsSnapshot(25).activeSseStreams, 1);
    releaseA();
    releaseA();
    assert.equal(getRuntimeMetricsSnapshot(25).activeSseStreams, 0);

    // Admin auth boundary
    assert.equal((await fetch(`${baseUrl}/api/diagnostics/runtime`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/diagnostics/runtime`, { headers: { cookie: memberCookie } })).status, 403);
    const okRes = await fetch(`${baseUrl}/api/diagnostics/runtime`, { headers: { cookie: adminCookie } });
    assert.equal(okRes.status, 200);
    const body = (await okRes.json()) as { ok: boolean; runtime: { slowRequestsTotal: number; eventLoopDelayMs: { p99: number } } };
    assert.equal(body.ok, true);
    assert.equal(body.runtime.slowRequestsTotal, 3);
    assert.equal(typeof body.runtime.eventLoopDelayMs.p99, "number");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    stopRuntimeMetrics();
  }
});
