import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import test from "node:test";

import { prepareServerDist } from "./dist-fixture.ts";
import { ephemeralPort } from "./ephemeral-port.ts";

const repo = path.resolve(import.meta.dirname, "..", "..");
const distDir = prepareServerDist();

async function stopChild(child: ChildProcess | null): Promise<void> {
  if (!child) return;
  if (child.exitCode === null && child.signalCode === null) {
    child.stdin?.write("shutdown\n");
    let timer: ReturnType<typeof setTimeout>;
    await Promise.race([
      once(child, "exit"),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 3_000);
      }),
    ]);
    clearTimeout(timer!);
  }
  if (child.exitCode === null && child.signalCode === null) {
    child.kill();
    await once(child, "exit");
  }
}

async function waitForHealth(
  base: string,
  child: ChildProcess,
  getOutput: () => string,
): Promise<"ready" | "exited"> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (child.exitCode !== null || child.signalCode !== null) return "exited";
    try {
      const response = await fetch(`${base}/api/health`);
      if (response.ok) return "ready";
    } catch {
      /* not up yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(
    `server did not start (${base}, exit=${child.exitCode ?? "running"}): ${getOutput().slice(-2_000)}`,
  );
}

async function startServer(
  dataDir: string,
  configPath: string,
  maxAttempts = 5,
): Promise<{ base: string; child: ChildProcess }> {
  let lastError: Error | null = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const port = await ephemeralPort();
    const base = `http://127.0.0.1:${port}`;
    const child = spawn(
      process.execPath,
      [path.join(distDir, "index.js")],
      {
        cwd: repo,
        env: {
          ...process.env,
          PORT: String(port),
          HOST: "127.0.0.1",
          CODEX_HUB_DATA: dataDir,
          CODEX_HUB_ALLOW_INITIAL_SETUP: "1",
          CODEX_HUB_SSH_CONFIG: configPath,
          CODEX_HUB_CLAUDE_BIN: "",
          CODEX_HUB_AGY_BIN: "",
        },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );

    let childOutput = "";
    const appendOutput = (chunk: Buffer | string) => {
      childOutput = (childOutput + String(chunk)).slice(-4_000);
    };
    child.stdout?.on("data", appendOutput);
    child.stderr?.on("data", appendOutput);

    try {
      const state = await waitForHealth(base, child, () => childOutput);
      if (state === "ready") return { base, child };

      // Allow any buffered stderr chunks from the dying child to flush.
      await new Promise((resolve) => setTimeout(resolve, 50));
      const portRace = /\b(?:EACCES|EADDRINUSE)\b/.test(childOutput);
      lastError = new Error(
        `server exited before ready on port ${port} (code=${child.exitCode}, signal=${child.signalCode}): ${childOutput.slice(-2_000)}`,
      );
      if (portRace && attempt < maxAttempts) continue;
      throw lastError;
    } catch (error) {
      await stopChild(child);
      throw error;
    }
  }
  throw lastError ?? new Error("server did not start after ephemeral port retries");
}

test("SSH config import API lists candidates and feeds the existing Host route", async (t) => {
  const dataDir = path.join(os.tmpdir(), `codex-hub-ssh-config-api-${crypto.randomUUID()}`);
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-hub-ssh-config-api-"));
  const configPath = path.join(fixtureDir, "config");
  const keyPath = path.join(fixtureDir, "id_ed25519");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(keyPath, "PRIVATE-KEY-MATERIAL\n");
  fs.writeFileSync(
    configPath,
    [
      "Host *",
      "  User root",
      "Host web web-prod",
      "  HostName 10.0.0.5",
      "  User deploy",
      "  Port 2222",
      `  IdentityFile "${keyPath}"`,
      "Host db",
      "  HostName db.internal",
    ].join("\n"),
  );

  let activeChild: ChildProcess | null = null;
  t.after(async () => {
    await stopChild(activeChild);
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(fixtureDir, { recursive: true, force: true });
    } catch {
      /* Windows can keep handles briefly after shutdown */
    }
  });

  const started = await startServer(dataDir, configPath);
  activeChild = started.child;
  const base = started.base;
  let cookie = "";

  async function call(pathname: string, init: { method?: string; body?: unknown } = {}) {
    const headers: Record<string, string> = {};
    if (cookie) headers.cookie = cookie;
    if (init.body !== undefined) headers["content-type"] = "application/json";
    const response = await fetch(`${base}${pathname}`, {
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

  const anonymous = await call("/api/ssh-config/hosts");
  assert.equal(anonymous.status, 401);

  const setup = await call("/api/auth/setup", {
    method: "POST",
    body: { username: "admin", password: "admin-password-123" },
  });
  assert.equal(setup.status, 200);

  const inventory = await call("/api/ssh-config/hosts");
  assert.equal(inventory.status, 200);
  const listed = inventory.body as {
    source: string;
    candidates: Array<{
      alias: string;
      aliases: string[];
      target: string;
      user: string | null;
      port: number | null;
      identityFile: string | null;
    }>;
    skipped: Array<{ aliases: string[]; reason: string }>;
  };
  assert.equal(listed.source, "CODEX_HUB_SSH_CONFIG");
  assert.deepEqual(listed.candidates.map((entry) => entry.alias), ["web", "web-prod", "db"]);
  assert.deepEqual(listed.skipped.map((entry) => entry.reason), ["wildcard"]);
  assert.equal(listed.candidates[0].target, "deploy@10.0.0.5");
  assert.equal(listed.candidates[0].identityFile, keyPath);
  assert.equal(fs.readFileSync(keyPath, "utf8"), "PRIVATE-KEY-MATERIAL\n");

  const candidate = listed.candidates[0];
  const created = await call("/api/hosts", {
    method: "POST",
    body: {
      name: candidate.alias,
      kind: "ssh",
      sshTarget: candidate.target,
      sshKeyPath: candidate.identityFile,
      sshPort: candidate.port === 22 ? undefined : candidate.port,
    },
  });
  assert.equal(created.status, 200);
  const host = (created.body as { host: Record<string, unknown> }).host;
  assert.equal(host.kind, "ssh");
  assert.equal(host.sshTarget, "deploy@10.0.0.5");
  assert.equal(host.sshPort, 2222);
  assert.equal(host.sshKeyPath, keyPath);
  assert.equal("sshKnownHostsPath" in host, false);
  assert.equal("providers" in host, false);

  const invalidHost = await call("/api/hosts", {
    method: "POST",
    body: { name: "bad", kind: "ssh", sshTarget: "*" },
  });
  assert.equal(invalidHost.status, 400);

  fs.rmSync(configPath);
  const missing = await call("/api/ssh-config/hosts");
  assert.equal(missing.status, 404);
  assert.equal((missing.body as { code: string }).code, "not_found");
  assert.equal((missing.body as { error: string }).error, "SSH config not found (CODEX_HUB_SSH_CONFIG)");

  fs.writeFileSync(configPath, `# ${"x".repeat(300 * 1024)}`);
  const oversized = await call("/api/ssh-config/hosts");
  assert.equal(oversized.status, 413);
  assert.equal((oversized.body as { code: string }).code, "payload_too_large");

  fs.writeFileSync(configPath, "Host bad\n  Port 0\n");
  const invalidConfig = await call("/api/ssh-config/hosts");
  assert.equal(invalidConfig.status, 200);
  const invalidBody = invalidConfig.body as {
    candidates: unknown[];
    skipped: Array<{ reason: string }>;
  };
  assert.equal(invalidBody.candidates.length, 0);
  assert.equal(invalidBody.skipped[0]?.reason, "invalid");
});
