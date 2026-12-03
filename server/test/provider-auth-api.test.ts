import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";

import { prepareServerDist } from "./dist-fixture.ts";
import { ephemeralPort } from "./ephemeral-port.ts";

const repo = path.resolve(import.meta.dirname, "..", "..");
const PORT = await ephemeralPort();
const BASE = `http://127.0.0.1:${PORT}`;
const distDir = prepareServerDist();
const dataDir = path.join(os.tmpdir(), `codex-hub-provider-auth-api-${crypto.randomUUID()}`);
fs.mkdirSync(dataDir, { recursive: true });

const child = spawn(
  process.execPath,
  [path.join(distDir, "index.js")],
  {
    cwd: repo,
    env: {
      ...process.env,
      PORT: String(PORT),
      HOST: "127.0.0.1",
      CODEX_HUB_DATA: dataDir,
      CODEX_HUB_ALLOW_INITIAL_SETUP: "1",
      CODEX_HUB_CLAUDE_BIN: "",
      CODEX_HUB_AGY_BIN: "",
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  },
);

let cookie = "";
let childOutput = "";
child.stdout?.on("data", (chunk) => {
  childOutput += String(chunk);
});
child.stderr?.on("data", (chunk) => {
  childOutput += String(chunk);
});

async function call(pathname: string, init: { method?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = {};
  if (cookie) headers.cookie = cookie;
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`${BASE}${pathname}`, {
    method: init.method,
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const session = (response.headers.getSetCookie?.() ?? []).find(
    (entry) => entry.startsWith("ch_session="),
  );
  if (session) cookie = session.split(";")[0];
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* keep text */
  }
  return { status: response.status, body };
}

async function waitForHealth() {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    try {
      const response = await fetch(`${BASE}/api/health`);
      if (response.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`server did not start: ${childOutput.slice(-2_000)}`);
}

interface MatrixBody {
  generatedAt: number;
  groups: Array<{
    hostId: string;
    name: string;
    kind: string;
    providers: Array<{
      provider: string;
      availability: string | null;
      version: string | null;
      loginStatus: string | null;
      cachedAt: number | null;
      expiresAt: number | null;
      stale: boolean;
      errorKind: string | null;
    }>;
  }>;
}

test("provider auth GET is passive and refresh is explicit and bounded", async (t) => {
  t.after(async () => {
    if (child.exitCode === null) {
      child.stdin.write("shutdown\n");
      let timer: ReturnType<typeof setTimeout>;
      await Promise.race([
        once(child, "exit"),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 3_000);
        }),
      ]);
      clearTimeout(timer!);
    }
    if (child.exitCode === null) {
      child.kill();
      await once(child, "exit");
    }
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* Windows can keep handles briefly after shutdown */
    }
  });
  await waitForHealth();

  assert.equal((await call("/api/hosts/provider-auth")).status, 401);
  assert.equal(
    (await call("/api/auth/setup", {
      method: "POST",
      body: { username: "admin", password: "admin-password-123" },
    })).status,
    200,
  );

  const created = await call("/api/hosts", {
    method: "POST",
    body: {
      name: "Auth matrix fixture",
      kind: "local",
      providers: ["codex"],
      // Absolute but absent: a probe reports a missing CLI without touching a
      // real Codex installation or reading CODEX_HOME.
      codexBin: path.join(dataDir, "missing-codex"),
    },
  });
  assert.equal(created.status, 200);
  const hostId = String((created.body as { host: { id: string } }).host.id);

  // A passive GET must not populate the cache. If it probed, `cachedAt` would
  // already be set by the time the response left the Gateway.
  const passive = await call("/api/hosts/provider-auth");
  assert.equal(passive.status, 200);
  const passiveMatrix = passive.body as MatrixBody;
  assert.equal(typeof passiveMatrix.generatedAt, "number");
  const passiveGroup = passiveMatrix.groups.find((group) => group.hostId === hostId);
  assert.ok(passiveGroup);
  assert.equal(passiveGroup.name, "Auth matrix fixture");
  assert.equal(passiveGroup.kind, "local");
  assert.equal(passiveGroup.providers.length, 1);
  assert.equal(passiveGroup.providers[0]?.provider, "codex");
  assert.equal(passiveGroup.providers[0]?.availability, null);
  assert.equal(passiveGroup.providers[0]?.cachedAt, null);
  assert.equal(passiveGroup.providers[0]?.stale, false);

  assert.equal(
    (await call("/api/hosts/provider-auth/refresh", { method: "POST", body: { targets: [] } })).status,
    400,
  );
  const refreshed = await call("/api/hosts/provider-auth/refresh", {
    method: "POST",
    body: { targets: [{ hostId, provider: "codex" }] },
  });
  assert.equal(refreshed.status, 200);
  const summary = refreshed.body as {
    requested: number;
    results: Array<{ status: string; provider: string }>;
  };
  assert.equal(summary.requested, 1);
  assert.equal(summary.results[0]?.status, "refreshed");

  const after = (await call("/api/hosts/provider-auth")).body as MatrixBody;
  const row = after.groups.find((group) => group.hostId === hostId)?.providers[0];
  assert.equal(row?.availability, "missing");
  assert.equal(row?.errorKind, "cli-missing");
  assert.equal(typeof row?.cachedAt, "number");
  assert.equal(typeof row?.expiresAt, "number");
  assert.equal(row?.stale, false);
  assert.doesNotMatch(JSON.stringify(after), /missing-codex|stderr|CODEX_HOME|sk-/i);

  const foreign = await call("/api/hosts/provider-auth/refresh", {
    method: "POST",
    body: { targets: [{ hostId: "not-a-host", provider: "codex" }] },
  });
  assert.equal(foreign.status, 200);
  const foreignResults = (foreign.body as { results: Array<{ status: string; reason: string }> })
    .results;
  assert.equal(foreignResults[0]?.status, "skipped");
  assert.equal(foreignResults[0]?.reason, "not_found");

  assert.equal(
    (
      await call(`/api/hosts/${encodeURIComponent(hostId)}`, {
        method: "PATCH",
        body: { enabled: false },
      })
    ).status,
    200,
  );
  const disabledMatrix = (await call("/api/hosts/provider-auth")).body as MatrixBody;
  assert.equal(disabledMatrix.groups.some((group) => group.hostId === hostId), false);
});
