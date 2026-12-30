import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { setTimeout as delay } from "node:timers/promises";
import { createSwrReadCache, singleFlight } from "../src/readCache.js";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-read-cache-678-"));
process.env.CODEX_HUB_DATA = tmpRoot;
process.env.CODEX_HUB_SECRET = "read-cache-678-secret";

const dbMod = await import("../src/db.js");
const authMod = await import("../src/auth.js");
const { createUsageRouter } = await import("../src/routes/usage.js");

test.after(() => {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

test("#678 singleFlight coalesces 10 concurrent identical reads and never caches errors", async () => {
  let runs = 0;
  const results = await Promise.all(
    Array.from({ length: 10 }, () =>
      singleFlight("sf-1", async () => {
        runs += 1;
        await delay(25);
        return "value-42";
      }),
    ),
  );
  assert.equal(runs, 1);
  assert.equal(results.every((r) => r === "value-42"), true);

  let errRuns = 0;
  await assert.rejects(() =>
    singleFlight("sf-err", async () => {
      errRuns += 1;
      throw new Error("boom");
    }),
  );
  const recovered = await singleFlight("sf-err", async () => {
    errRuns += 1;
    return "ok-after-error";
  });
  assert.equal(errRuns, 2);
  assert.equal(recovered, "ok-after-error");
});

test("#678 createSwrReadCache enforces tenant isolation, stale refresh, error preservation, and LRU eviction", async () => {
  let now = 1_000;
  const errors: string[] = [];
  const cache = createSwrReadCache<string>({
    id: "testSwr",
    maxEntries: 2,
    freshTtlMs: 100,
    staleTtlMs: 1_000,
    now: () => now,
    onRefreshError: (code) => errors.push(code),
  });

  // Strict tenant prefix check
  await assert.rejects(() => cache.read("no-prefix", async () => "x"));

  // Tenant isolation
  assert.equal(await cache.read("u1:k", async () => "v-u1"), "v-u1");
  assert.equal(await cache.read("u2:k", async () => "v-u2"), "v-u2");
  assert.equal(await cache.read("u1:k", async () => "wrong"), "v-u1");

  // Stale hit returns old value and triggers async refresh
  now = 1_300;
  const staleVal = await cache.read("u1:k", async () => "v-u1-refreshed");
  assert.equal(staleVal, "v-u1");
  await delay(15);
  assert.equal(await cache.read("u1:k", async () => "unused"), "v-u1-refreshed");

  // Background refresh error preserves stale value and logs error code
  now = 1_600;
  const kept = await cache.read("u1:k", async () => {
    throw Object.assign(new Error("upstream down"), { code: "E_UPSTREAM" });
  });
  assert.equal(kept, "v-u1-refreshed");
  await delay(15);
  assert.deepEqual(errors, ["E_UPSTREAM"]);
  assert.equal(cache.stats().backgroundRefreshErrors, 1);

  // LRU maxEntries=2 evicts oldest
  await cache.read("u3:k", async () => "v-u3");
  assert.equal(cache.stats().entries, 2);
});

test("#678 usage read endpoints keep Cache-Control: no-store and invalidate on PUT /settings", async () => {
  const user = dbMod.createUser({
    id: "u-swr-usage",
    username: "swr_usage_user",
    passwordHash: authMod.hashPassword("pw-1"),
    role: "member",
  });
  const cookie = `ch_session=${authMod.createSessionToken(user.id)}`;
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
  app.use(express.json());
  app.use("/api/usage", createUsageRouter({ now: () => 1_700_000_000_000 }));

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/usage`;
  try {
    const r1 = await fetch(`${baseUrl}/overview?range=7d`, { headers: { cookie } });
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get("cache-control"), "no-store");

    const r2 = await fetch(`${baseUrl}/settings`, { headers: { cookie } });
    const settingsPayload = (await r2.json()) as { settings: Record<string, unknown> };
    const put = await fetch(`${baseUrl}/settings`, {
      method: "PUT",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify(settingsPayload.settings),
    });
    assert.equal(put.status, 200);
    assert.equal(put.headers.get("cache-control"), "no-store");

    const r3 = await fetch(`${baseUrl}/overview?range=7d`, { headers: { cookie } });
    assert.equal(r3.status, 200);
    assert.equal(r3.headers.get("cache-control"), "no-store");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
