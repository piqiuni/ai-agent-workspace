import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "w20-device-storage-test-"));
const dataDir = path.join(tmpRoot, "sovrel-data");
fs.mkdirSync(dataDir, { recursive: true });
process.env.CODEX_HUB_DATA = dataDir;

const dbMod = await import("../src/db.js");
const authMod = await import("../src/auth.js");
const storageMod = await import("../src/deviceStorage.js");
const { deviceStorageRouter } = await import("../src/routes/deviceStorage.js");

test.after(() => {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    /* ignore cleanup timing */
  }
});

test("scanLocalDeviceStorage measures all 5 agent buckets and isolates protected vs cleanable bytes", () => {
  const fakeHome = path.join(tmpRoot, "home");
  fs.mkdirSync(path.join(fakeHome, ".codex", "log"), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, ".codex", "sessions"), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, ".gemini", "antigravity", "logs"), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, ".gemini", "antigravity", "brain"), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, ".claude", "debug"), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, ".paseo", "logs"), { recursive: true });
  fs.mkdirSync(path.join(dataDir, "handoff-archives"), { recursive: true });

  fs.writeFileSync(path.join(fakeHome, ".codex", "log", "app.log"), Buffer.alloc(4096, 65));
  fs.writeFileSync(path.join(fakeHome, ".codex", "auth.json"), Buffer.alloc(512, 66));
  fs.writeFileSync(path.join(fakeHome, ".codex", "sessions", "t1.jsonl"), Buffer.alloc(2048, 67));
  fs.writeFileSync(path.join(fakeHome, ".gemini", "antigravity", "logs", "dev.log"), Buffer.alloc(1024, 68));
  fs.writeFileSync(path.join(fakeHome, ".gemini", "antigravity", "brain", "artifact.png"), Buffer.alloc(3072, 69));
  fs.writeFileSync(path.join(fakeHome, ".claude", "debug", "c.log"), Buffer.alloc(2048, 70));
  fs.writeFileSync(path.join(fakeHome, ".paseo", "paseo.db"), Buffer.alloc(1500, 71));
  fs.writeFileSync(path.join(dataDir, "handoff-archives", "old.md"), Buffer.alloc(3000, 72));
  fs.writeFileSync(path.join(dataDir, "hub.db"), Buffer.alloc(2500, 73));

  const fakeHost = {
    id: "h-scan",
    userId: "u-scan",
    config: { name: "local", kind: "local" as const },
    createdAt: 1,
    updatedAt: 1,
  };

  const report = storageMod.scanLocalDeviceStorage(fakeHost, {
    homeDir: fakeHome,
    dataDir,
    codexHome: path.join(fakeHome, ".codex"),
  });

  assert.equal(report.agents.length, 5);
  assert.equal(report.scanMethod, "local-fs");
  const codex = report.agents.find((a) => a.agent === "codex")!;
  assert.equal(codex.reclaimableBytes, 4096);
  assert.equal(codex.protectedBytes, 512 + 2048);

  const sovrel = report.agents.find((a) => a.agent === "sovrel")!;
  assert.equal(sovrel.reclaimableBytes, 3000);
  assert.ok(sovrel.protectedBytes >= 2500);
});

test("cleanupDeviceStorage rejects unknown/protected IDs, preserves DB/auth, and cleans allowlisted cache", async () => {
  const fakeHome = path.join(tmpRoot, "home-clean");
  const logDir = path.join(fakeHome, ".codex", "log");
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(path.join(logDir, "old.log"), Buffer.alloc(1200, 97));
  // Even if a protected DB filename sits inside a log dir, cleanup skips it safely
  fs.writeFileSync(path.join(logDir, "state.db"), Buffer.alloc(300, 98));
  fs.writeFileSync(path.join(fakeHome, ".codex", "auth.json"), '{"token":"keep"}');

  const fakeHost = {
    id: "h-clean",
    userId: "u-clean",
    config: { name: "local", kind: "local" as const },
    createdAt: 1,
    updatedAt: 1,
  };

  const overrides = {
    homeDir: fakeHome,
    dataDir,
    codexHome: path.join(fakeHome, ".codex"),
  };

  await assert.rejects(
    () => storageMod.cleanupDeviceStorage(fakeHost, ["codex.protected"], overrides),
    /protected/i,
  );
  await assert.rejects(
    () => storageMod.cleanupDeviceStorage(fakeHost, ["../../etc/passwd"], overrides),
    /unknown|disallowed/i,
  );

  const cleaned = await storageMod.cleanupDeviceStorage(fakeHost, ["codex.logs"], overrides);
  assert.equal(cleaned.freedBytes, 1200);
  assert.equal(cleaned.removedFiles, 1);
  assert.equal(fs.existsSync(path.join(logDir, "old.log")), false);
  assert.equal(fs.existsSync(path.join(logDir, "state.db")), true);
  assert.equal(fs.existsSync(path.join(fakeHome, ".codex", "auth.json")), true);
});

test("parseDuFallbackOutput and HTTP /api/hosts/:id/storage routes work cleanly", async () => {
  const userId = "u-storage-http";
  dbMod.createUser({
    id: userId,
    username: "storage_user",
    passwordHash: authMod.hashPassword("pw-123456"),
    role: "admin",
  });
  const hostId = "h-storage-local";
  dbMod.insertHost(userId, hostId, { name: "win", kind: "local" });
  const host = dbMod.getHost(userId, hostId)!;

  const duParsed = storageMod.parseDuFallbackOutput(
    host,
    "120\tcodex\t/home/u/.codex\n64\tclaude\t/home/u/.claude\n",
  );
  assert.equal(duParsed.scanMethod, "ssh-du");
  assert.equal(duParsed.totalBytes, (120 + 64) * 1024);

  const cookie = `ch_session=${authMod.createSessionToken(userId)}`;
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
  app.use("/api/hosts", deviceStorageRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}/api/hosts`;
  try {
    const res = await fetch(`${baseUrl}/${hostId}/storage`, { headers: { cookie } });
    assert.equal(res.status, 200);
    const json = (await res.json()) as { agents: unknown[] };
    assert.equal(json.agents.length, 5);

    const badCleanup = await fetch(`${baseUrl}/${hostId}/storage/cleanup`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ categoryIds: ["sovrel.protected"] }),
    });
    assert.equal(badCleanup.status, 403);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
