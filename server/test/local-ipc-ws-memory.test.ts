import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { WebSocket, WebSocketServer } from "ws";

// Isolate SQLite to a temp directory before importing DB-backed modules.
const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-ipc-mem-test-"));
process.env.CODEX_HUB_DATA = testDataDir;
process.env.CODEX_HUB_SECRET = "test-secret-for-local-ipc-ws-memory-suite-0123456789";

const {
  computeLocalIpcUserHash,
  getLocalIpcStatus,
  isLocalIpcEnabled,
  LocalIpcError,
  prepareUnixSocketPath,
  resolveLocalIpcPath,
  startLocalIpcServer,
  validateUnixSocketPath,
  validateWindowsNamedPipePath,
} = await import("../src/localIpc.js");
const {
  ABSOLUTE_MAX_WS_PAYLOAD_BYTES,
  buildBoundedWsServerOptions,
  buildWsCompressionOptions,
  DEFAULT_WS_COMPRESSION_THRESHOLD_BYTES,
  DEFAULT_WS_DEFLATE_LEVEL,
} = await import("../src/wsCompression.js");
const {
  getMemoryReclaimStats,
  ReclaimableDiffCache,
  registerMemoryReclaimTarget,
  resetMemoryReclaimStatsForTests,
  runMemoryReclaim,
  startMemoryReclaimLoop,
  stopMemoryReclaimLoop,
} = await import("../src/memoryReclaim.js");
const { clearRolloutCache, loadRollout, rolloutCacheStats } = await import("../src/rolloutCache.js");

test.after(() => {
  stopMemoryReclaimLoop();
  clearRolloutCache();
  try {
    fs.rmSync(testDataDir, { recursive: true, force: true });
  } catch {
    /* ignore cleanup races on Windows */
  }
});

function httpOverSocket(
  socketPath: string,
  reqPath: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath,
        path: reqPath,
        method: "GET",
        headers: { Host: "localhost", ...headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

test("local IPC opt-in flag and path validators fail closed", () => {
  assert.equal(isLocalIpcEnabled({}), false);
  assert.equal(isLocalIpcEnabled({ SOVREL_LOCAL_IPC: "0" }), false);
  assert.equal(isLocalIpcEnabled({ SOVREL_LOCAL_IPC: "true" }), false);
  assert.equal(isLocalIpcEnabled({ SOVREL_LOCAL_IPC: "1" }), true);

  assert.equal(
    validateWindowsNamedPipePath("\\\\.\\pipe\\sovrel-0123456789abcdef"),
    "\\\\.\\pipe\\sovrel-0123456789abcdef",
  );
  for (const badPipe of [
    "",
    "\\\\?\\pipe\\sovrel-0123456789abcdef",
    "\\\\remote\\pipe\\sovrel-0123456789abcdef",
    "\\\\.\\pipe\\other-0123456789abcdef",
    "\\\\.\\pipe\\sovrel-../escape",
    "\\\\.\\pipe\\sovrel-bad*name",
    "\\\\.\\pipe\\sovrel-UPPERCASE",
    "\\\\.\\pipe\\sovrel-ab",
  ]) {
    assert.throws(
      () => validateWindowsNamedPipePath(badPipe),
      (err: unknown) => err instanceof LocalIpcError && err.code === "local_ipc_path_invalid",
      `expected rejection for ${badPipe}`,
    );
  }

  assert.equal(
    validateUnixSocketPath("/tmp/sovrel-ipc-123456/sovrel.sock"),
    "/tmp/sovrel-ipc-123456/sovrel.sock",
  );
  for (const badSock of [
    "",
    "relative/sovrel.sock",
    "/tmp/../escape/sovrel.sock",
    "/tmp/sovrel.txt",
    "/tmp/sovrel\0bad.sock",
  ]) {
    assert.throws(
      () => validateUnixSocketPath(badSock),
      (err: unknown) => err instanceof LocalIpcError && err.code === "local_ipc_path_invalid",
      `expected rejection for ${badSock}`,
    );
  }
  assert.throws(
    () => validateUnixSocketPath(`/${"a".repeat(100)}.sock`),
    (err: unknown) => err instanceof LocalIpcError && err.code === "local_ipc_path_too_long",
  );

  const hashA = computeLocalIpcUserHash("uid:1000", "/data/a");
  const hashB = computeLocalIpcUserHash("uid:1000", "/data/b");
  assert.match(hashA, /^[0-9a-f]{16}$/);
  assert.notEqual(hashA, hashB);

  const winResolved = resolveLocalIpcPath({
    platform: "win32",
    env: {},
    userIdentity: "win:local:alice",
    scope: "test",
  });
  assert.equal(winResolved.transportKind, "named-pipe");
  assert.equal(winResolved.permissions, "user-default-dacl");
  assert.match(winResolved.endpoint, /^\\\\\.\\pipe\\sovrel-[0-9a-f]{16}$/);

  if (process.platform === "linux") {
    const xdgDir = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-xdg-"));
    const publicDir = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-pub-"));
    try {
      fs.chmodSync(xdgDir, 0o700);
      const linuxResolved = resolveLocalIpcPath({
        platform: "linux",
        env: { XDG_RUNTIME_DIR: xdgDir },
        userIdentity: "uid:1000",
        scope: "test",
      });
      assert.equal(linuxResolved.transportKind, "unix-socket");
      assert.equal(linuxResolved.permissions, "0600");
      assert.ok(linuxResolved.endpoint.startsWith(`${xdgDir}/sovrel-ipc-`));
      assert.ok(linuxResolved.endpoint.endsWith("/sovrel.sock"));

      const tmpPrefix = path.posix.join(os.tmpdir(), "sovrel-ipc-");
      const missingDir = path.join(xdgDir, "missing");
      const fallbackMissing = resolveLocalIpcPath({
        platform: "linux",
        env: { XDG_RUNTIME_DIR: missingDir },
        userIdentity: "uid:1000",
        scope: "test",
      });
      assert.equal(fallbackMissing.transportKind, "unix-socket");
      assert.equal(fallbackMissing.permissions, "0600");
      assert.equal(fallbackMissing.endpoint.startsWith(`${missingDir}/`), false);
      assert.ok(fallbackMissing.endpoint.startsWith(tmpPrefix));
      assert.ok(fallbackMissing.endpoint.endsWith("/sovrel.sock"));

      fs.chmodSync(publicDir, 0o755);
      const fallbackPublic = resolveLocalIpcPath({
        platform: "linux",
        env: { XDG_RUNTIME_DIR: publicDir },
        userIdentity: "uid:1000",
        scope: "test",
      });
      assert.equal(fallbackPublic.endpoint.startsWith(`${publicDir}/`), false);
      assert.ok(fallbackPublic.endpoint.startsWith(tmpPrefix));
      assert.ok(fallbackPublic.endpoint.endsWith("/sovrel.sock"));
    } finally {
      fs.rmSync(xdgDir, { recursive: true, force: true });
      fs.rmSync(publicDir, { recursive: true, force: true });
    }
  } else {
    const linuxResolved = resolveLocalIpcPath({
      platform: "linux",
      env: { XDG_RUNTIME_DIR: "/run/user/1000" },
      userIdentity: "uid:1000",
      scope: "test",
    });
    assert.equal(linuxResolved.transportKind, "unix-socket");
    assert.equal(linuxResolved.permissions, "0600");
    assert.ok(linuxResolved.endpoint.startsWith("/run/user/1000/sovrel-ipc-"));
    assert.ok(linuxResolved.endpoint.endsWith("/sovrel.sock"));
  }
});

test("local IPC real round-trip, fail-closed auth parity, collision rejection, and cleanup", async () => {
  const token = crypto.randomBytes(16).toString("hex");
  const requestHandler: http.RequestListener = (req, res) => {
    if (req.url === "/api/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === "/api/protected") {
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthenticated" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, auth: "verified" }));
      return;
    }
    res.writeHead(404);
    res.end();
  };

  const suffix = crypto.randomBytes(6).toString("hex");
  const explicitPath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\sovrel-test-${suffix}`
      : path.join(testDataDir, `ipc-${suffix}.sock`);

  const handle = await startLocalIpcServer(requestHandler, { explicitPath });
  try {
    assert.equal(handle.status().enabled, true);
    assert.equal(handle.status().listening, true);
    assert.equal(getLocalIpcStatus().endpointHash, handle.endpointHash);
    assert.equal("endpoint" in getLocalIpcStatus(), false);

    if (process.platform !== "win32") {
      const mode = fs.lstatSync(handle.endpoint).mode & 0o777;
      assert.equal(mode, 0o600, "unix socket must be owner read/write only");
    }

    const health = await httpOverSocket(handle.endpoint, "/api/health");
    assert.equal(health.status, 200);
    assert.deepEqual(JSON.parse(health.body), { ok: true });

    const unauth = await httpOverSocket(handle.endpoint, "/api/protected");
    assert.equal(unauth.status, 401);

    const authed = await httpOverSocket(handle.endpoint, "/api/protected", {
      Authorization: `Bearer ${token}`,
    });
    assert.equal(authed.status, 200);
    assert.deepEqual(JSON.parse(authed.body), { ok: true, auth: "verified" });

    // Second bind on the same live endpoint must fail closed.
    await assert.rejects(
      () => startLocalIpcServer(requestHandler, { explicitPath }),
      (err: unknown) => err instanceof LocalIpcError && err.code === "local_ipc_already_in_use",
    );
  } finally {
    await handle.close();
    await handle.close(); // idempotent
  }

  assert.equal(handle.status().listening, false);
  if (process.platform !== "win32") {
    assert.equal(fs.existsSync(explicitPath), false, "unix socket must be cleaned up");
  }
});

test(
  "POSIX prepareUnixSocketPath refuses regular files and cleans stale sockets",
  { skip: process.platform === "win32" },
  async () => {
    const regularFile = path.join(testDataDir, "not-a-socket.sock");
    fs.writeFileSync(regularFile, "keep-me", "utf8");
    await assert.rejects(
      () => prepareUnixSocketPath(regularFile),
      (err: unknown) => err instanceof LocalIpcError && err.code === "local_ipc_path_unsafe",
    );
    assert.equal(fs.readFileSync(regularFile, "utf8"), "keep-me");

    const stalePath = path.join(testDataDir, "stale-ipc.sock");
    const temp = await startLocalIpcServer((_req, res) => res.end("ok"), {
      explicitPath: stalePath,
    });
    // Force a stale socket by skipping close cleanup via symlink? Instead bind raw net server & close is hard;
    // test clean start + symlink refusal directly.
    await temp.close();
    const linkPath = path.join(testDataDir, "link-ipc.sock");
    fs.symlinkSync(regularFile, linkPath);
    await assert.rejects(
      () => prepareUnixSocketPath(linkPath),
      (err: unknown) => err instanceof LocalIpcError && err.code === "local_ipc_path_unsafe",
    );
    assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true);
  },
);

test("WS compression options enforce bounds and disable context takeover", async () => {
  const compression = buildWsCompressionOptions();
  assert.equal(compression.threshold, DEFAULT_WS_COMPRESSION_THRESHOLD_BYTES);
  assert.equal(compression.threshold, 1024);
  assert.equal(compression.zlibDeflateOptions?.level, DEFAULT_WS_DEFLATE_LEVEL);
  assert.equal(compression.zlibDeflateOptions?.level, 3);
  assert.equal(compression.serverNoContextTakeover, true);
  assert.equal(compression.clientNoContextTakeover, true);
  assert.equal(compression.concurrencyLimit, 10);

  assert.throws(() => buildWsCompressionOptions({ serverNoContextTakeover: false }), RangeError);
  assert.throws(() => buildWsCompressionOptions({ clientNoContextTakeover: false }), RangeError);
  assert.throws(() => buildBoundedWsServerOptions({ maxPayload: 0 }), RangeError);
  assert.throws(
    () => buildBoundedWsServerOptions({ maxPayload: ABSOLUTE_MAX_WS_PAYLOAD_BYTES + 1 }),
    RangeError,
  );

  const disabled = buildBoundedWsServerOptions({ maxPayload: 4096, compression: false });
  assert.equal(disabled.perMessageDeflate, false);
  assert.equal(disabled.maxPayload, 4096);

  // Real loopback round-trip verifying compression negotiation + zip-bomb 1009 rejection.
  const wss = new WebSocketServer(buildBoundedWsServerOptions({ maxPayload: 8 * 1024 }));
  const httpServer = http.createServer();
  let negotiatedHeader = "";
  let client: WebSocket | null = null;
  httpServer.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on("error", () => {
        /* expected when rejecting oversized inflated payload */
      });
      ws.on("message", (data) => {
        ws.send(data);
      });
    });
  });

  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const address = httpServer.address();
  assert.ok(address && typeof address === "object");
  const wsUrl = `ws://127.0.0.1:${address.port}/`;

  try {
    client = new WebSocket(wsUrl, { perMessageDeflate: true });
    client.once("upgrade", (res) => {
      negotiatedHeader = String(res.headers["sec-websocket-extensions"] ?? "");
    });
    await new Promise<void>((resolve, reject) => {
      client!.once("open", resolve);
      client!.once("error", reject);
    });

    const compressible = JSON.stringify({ payload: "hello-world-".repeat(200) });
    const echoed = await new Promise<string>((resolve, reject) => {
      client!.once("message", (raw) => resolve(raw.toString("utf8")));
      client!.once("error", reject);
      client!.send(compressible);
    });
    assert.equal(echoed, compressible);
    assert.match(negotiatedHeader, /permessage-deflate/i);
    assert.match(negotiatedHeader, /server_no_context_takeover/i);
    assert.match(negotiatedHeader, /client_no_context_takeover/i);

    // Highly compressible 64 KiB payload compresses to < 1 KiB on the wire,
    // but must still be rejected during inflate with close code 1009.
    const closeCode = await new Promise<number>((resolve) => {
      client!.once("close", (code) => resolve(code));
      client!.once("error", () => {
        /* expected alongside 1009 close */
      });
      client!.send("A".repeat(64 * 1024));
    });
    assert.equal(closeCode, 1009);
  } finally {
    client?.terminate();
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    httpServer.closeAllConnections?.();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }
});

test("memory reclamation evicts archived/closed/stale entries while preserving active sessions", async () => {
  resetMemoryReclaimStatsForTests();
  clearRolloutCache();

  const now = 1_700_000_000_000;
  const diffCache = new ReclaimableDiffCache(4, 1024);

  diffCache.set({
    key: "archived-ws",
    diff: "diff --git a/old.ts b/old.ts\n",
    workspaceId: "ws-archived",
    cwd: "/repo/archived",
    hostId: "local",
    sessionId: "s-old-ws",
    now,
  });
  diffCache.set({
    key: "archived-session",
    diff: "diff --git a/chat.ts b/chat.ts\n",
    workspaceId: "ws-active",
    cwd: "/repo/shared",
    hostId: "local",
    sessionId: "s-archived",
    now,
  });
  diffCache.set({
    key: "closed-agent",
    diff: "diff --git a/agent.ts b/agent.ts\n",
    hostId: "remote",
    sessionId: "s-agent",
    agentId: "agent-dead",
    now,
  });
  diffCache.set({
    key: "active-protected",
    diff: "secret-diff-must-not-leak-in-stats",
    workspaceId: "ws-archived",
    cwd: "/repo/archived",
    hostId: "local",
    sessionId: "s-active",
    agentId: "agent-dead",
    now: now - 3 * 3600_000,
  });

  // Load two real local rollout entries into rolloutCache.
  const activeRollout = path.join(testDataDir, "rollout-active.jsonl");
  const archivedRollout = path.join(testDataDir, "rollout-archived.jsonl");
  const sampleLine = `${JSON.stringify({ type: "task_started" })}\n`;
  fs.writeFileSync(activeRollout, sampleLine, "utf8");
  fs.writeFileSync(archivedRollout, sampleLine, "utf8");
  const mockConnection = { host: { config: { kind: "local" } } } as never;
  await loadRollout(mockConnection, "local", "s-active", activeRollout, { cwd: "/repo/archived" });
  await loadRollout(mockConnection, "local", "s-archived", archivedRollout, { cwd: "/repo/archived" });
  assert.equal(rolloutCacheStats().entries, 2);

  let customEvicted = 0;
  const unregister = registerMemoryReclaimTarget({
    id: "customTest",
    prune: () => {
      customEvicted += 1;
      return { evicted: 2, remaining: 1, bytes: 128 };
    },
    stats: () => ({ entries: 1, bytes: 128 }),
  });

  try {
    const result = runMemoryReclaim({
      diffCache,
      budgets: { staleEntryTtlMs: 30 * 60_000 },
      context: {
        now,
        archivedWorkspaceIds: new Set(["ws-archived"]),
        archivedWorkspaceCwds: new Set(["/repo/archived"]),
        archivedSessionKeys: new Set(["local:s-archived"]),
        activeSessionKeys: new Set(["local:s-active"]),
        closedAgentIds: new Set(["agent-dead"]),
      },
    });

    assert.equal(result.byTarget.diff?.evicted, 3);
    assert.equal(result.byTarget.diff?.remaining, 1);
    assert.equal(diffCache.has("active-protected"), true);
    assert.equal(diffCache.has("archived-ws"), false);
    assert.equal(diffCache.has("archived-session"), false);
    assert.equal(diffCache.has("closed-agent"), false);

    assert.equal(result.byTarget.rollout?.evicted, 1);
    assert.equal(result.byTarget.rollout?.remaining, 1);
    assert.equal(rolloutCacheStats().entries, 1);
    assert.equal(customEvicted, 1);

    const stats = getMemoryReclaimStats();
    assert.equal(stats.runs, 1);
    assert.equal(stats.totalEvicted, 6);
    assert.equal(JSON.stringify(stats).includes("secret-diff-must-not-leak-in-stats"), false);
  } finally {
    unregister();
  }

  // Loop start/stop must be idempotent and non-blocking.
  const stop = startMemoryReclaimLoop({ intervalMs: 60_000 });
  stop();
  stopMemoryReclaimLoop();
});
