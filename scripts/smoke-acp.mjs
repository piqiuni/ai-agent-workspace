import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const fixture = path.join(here, "fixtures/acp/agent-fixture.mjs");
const tempBase = await realpath(tmpdir());
const temp = await mkdtemp(path.join(tempBase, "agent-workspace-acp-"));

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function ready(url, child) {
  for (let attempt = 0; attempt < 100 && child.exitCode === null; attempt++) {
    const response = await fetch(url, { signal: AbortSignal.timeout(1_000) }).catch(() => null);
    if (response?.ok) return;
    await delay(100);
  }
  throw new Error(`Gateway did not start: ${url}`);
}

class SseReader {
  events = [];
  controller = new AbortController();
  decoder = new TextDecoder();
  buffer = "";
  response;
  error = null;

  constructor(url, cookie) {
    this.url = url;
    this.cookie = cookie;
  }

  async open() {
    this.response = await fetch(this.url, {
      headers: { cookie: this.cookie },
      signal: this.controller.signal,
    });
    assert.equal(this.response.status, 200);
    void this.read();
  }

  async read() {
    const reader = this.response.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) return;
        this.buffer += this.decoder.decode(value, { stream: true });
        let boundary = this.buffer.indexOf("\n\n");
        while (boundary >= 0) {
          const block = this.buffer.slice(0, boundary);
          this.buffer = this.buffer.slice(boundary + 2);
          this.consume(block);
          boundary = this.buffer.indexOf("\n\n");
        }
      }
    } catch (error) {
      if (this.controller.signal.aborted) return;
      this.error = error instanceof Error ? error.message : String(error);
    }
  }

  consume(block) {
    let event = "message";
    let data = "";
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data += line.slice(5).trim();
    }
    if (!data) return;
    this.events.push({ event, data: JSON.parse(data) });
  }

  async waitFor(predicate, label, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = this.events.find(predicate);
      if (found) return found;
      await delay(50);
    }
    throw new Error(`Timed out waiting for ${label}`);
  }

  close() {
    this.controller.abort();
  }
}

let cookie = "";
let hub = null;

async function call(url, options = {}) {
  const response = await fetch(url, {
    method: options.method ?? "GET",
    headers: {
      "content-type": "application/json",
      ...(cookie ? { cookie } : {}),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const setCookie = response.headers.getSetCookie?.() ?? [];
  if (setCookie.length > 0) cookie = setCookie[0].split(";")[0];
  const body = await response.json().catch(() => null);
  return { status: response.status, body };
}

try {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  hub = spawn(process.execPath, ["server/dist/index.js"], {
    cwd: root,
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(port),
      CODEX_HUB_DATA: temp,
      CODEX_HUB_SECRET: randomBytes(32).toString("hex"),
      CODEX_HUB_ALLOW_INITIAL_SETUP: "1",
      CODEX_HUB_AGY_ACP_ARGS: JSON.stringify([fixture]),
    },
    stdio: ["pipe", "inherit", "inherit"],
    windowsHide: true,
  });
  await ready(`${url}/api/health`, hub);

  const username = "acp-smoke";
  const password = randomBytes(24).toString("hex");
  const setup = await call(`${url}/api/auth/setup`, {
    method: "POST",
    body: { username, password },
  });
  assert.equal(setup.status, 200);
  const login = await call(`${url}/api/auth/login`, {
    method: "POST",
    body: { username, password },
  });
  assert.equal(login.status, 200);
  assert.ok(cookie.startsWith("ch_session="));

  const createdHost = await call(`${url}/api/hosts`, {
    method: "POST",
    body: {
      name: "ACP fixture host",
      kind: "local",
      agyBin: process.execPath,
    },
  });
  assert.equal(createdHost.status, 200);
  const hostId = createdHost.body.host.id;

  const createdWorkspace = await call(`${url}/api/workspaces`, {
    method: "POST",
    body: { hostId, cwd: temp },
  });
  assert.equal(createdWorkspace.status, 201);
  const workspaceId = createdWorkspace.body.workspace.id;
  const verified = await call(`${url}/api/workspaces/${workspaceId}/verify`, {
    method: "POST",
    body: {},
  });
  assert.equal(verified.status, 200);

  const descriptor = await call(`${url}/api/providers?hostId=${hostId}`);
  assert.equal(descriptor.status, 200);
  const agyDescriptor = descriptor.body.providers.find((entry) => entry.provider === "agy");
  assert.equal(agyDescriptor.availability, "available");
  assert.equal(agyDescriptor.adapterMode, "acp");
  assert.equal(agyDescriptor.capabilities.send, "supported");
  assert.equal(agyDescriptor.capabilities.approval, "supported");

  const createdSession = await call(`${url}/api/hosts/${hostId}/sessions`, {
    method: "POST",
    body: { provider: "agy", workspaceId, permission: "default" },
  });
  assert.equal(createdSession.status, 201);
  const sessionId = createdSession.body.sessionId;
  assert.match(sessionId, /^agy:fixture-\d+$/);
  const nativeId = sessionId.slice("agy:".length);

  const index = await call(
    `${url}/api/sessions?host=${hostId}&provider=agy&limit=20`,
  );
  assert.equal(index.status, 200);
  assert.ok(index.body.sessions.some((entry) => entry.id === sessionId));
  const conversations = await call(
    `${url}/api/hosts/${hostId}/agy/conversations`,
  );
  assert.equal(conversations.status, 200);
  assert.ok(
    conversations.body.conversations.some(
      (entry) => entry.conversationId === nativeId,
    ),
  );

  const sse = new SseReader(
    `${url}/api/hosts/${hostId}/agy/conversations/${nativeId}/stream`,
    cookie,
  );
  await sse.open();
  await sse.waitFor((entry) => entry.event === "snapshot", "ACP snapshot");

  const prompt = await call(
    `${url}/api/hosts/${hostId}/agy/conversations/${nativeId}/messages`,
    { method: "POST", body: { text: "Run the ACP smoke prompt" } },
  );
  assert.equal(prompt.status, 200);
  assert.equal(prompt.body.mode, "start");

  const request = await sse.waitFor(
    (entry) => entry.event === "request",
    "ACP request permission",
  );
  assert.equal(request.data.method, "session/request_permission");
  assert.match(String(request.data.params.reason), /Run fixture command/);

  const inbox = await call(`${url}/api/hosts/${hostId}/requests`);
  assert.equal(inbox.status, 200);
  assert.equal(inbox.body.connected, true);
  assert.ok(
    inbox.body.requests.some(
      (entry) => entry.method === "session/request_permission",
    ),
  );

  const approval = await call(
    `${url}/api/hosts/${hostId}/sessions/${sessionId}/approvals/${request.data.id}`,
    { method: "POST", body: { decision: "approved" } },
  );
  assert.equal(approval.status, 200);

  const usage = await sse.waitFor(
    (entry) => entry.event === "usage",
    "ACP usage update",
    15_000,
  );
  assert.equal(usage.data.used, 53_000);
  assert.equal(usage.data.size, 200_000);
  assert.equal(usage.data.steps, 1);
  await sse.waitFor(
    (entry) =>
      entry.event === "status" && entry.data.status === "idle",
    "ACP idle status",
  );

  const detail = await call(
    `${url}/api/hosts/${hostId}/agy/conversations/${nativeId}`,
  );
  assert.equal(detail.status, 200);
  const turn = detail.body.turns[0];
  assert.equal(turn.status, "completed");
  assert.ok(
    turn.items.some(
      (entry) => entry.type === "functionCall" && entry.tool?.status === "completed",
    ),
  );
  assert.ok(
    turn.items.some(
      (entry) => entry.type === "agentMessage" && entry.text?.includes("Hello"),
    ),
  );

  const config = await call(
    `${url}/api/hosts/${hostId}/agy/conversations/${nativeId}/config`,
    { method: "POST", body: { configId: "thought_level", value: "high" } },
  );
  assert.equal(config.status, 200);
  assert.equal(
    config.body.configOptions.find((entry) => entry.id === "thought_level")?.currentValue,
    "high",
  );

  const longPrompt = await call(
    `${url}/api/hosts/${hostId}/agy/conversations/${nativeId}/messages`,
    { method: "POST", body: { text: "/long smoke cancellation" } },
  );
  assert.equal(longPrompt.status, 200);
  await sse.waitFor(
    (entry) => entry.event === "status" && entry.data.status === "running",
    "ACP running status",
  );
  const interrupted = await call(
    `${url}/api/hosts/${hostId}/agy/conversations/${nativeId}/interrupt`,
    { method: "POST", body: {} },
  );
  assert.equal(interrupted.status, 200);
  await sse.waitFor(
    (entry) => entry.event === "status" && entry.data.status === "idle",
    "ACP idle after cancel",
  );
  const cancelled = await call(
    `${url}/api/hosts/${hostId}/agy/conversations/${nativeId}`,
  );
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.turns.at(-1)?.status, "cancelled");
  assert.equal(cancelled.body.usage?.used, 53_000);

  let browser = null;
  try {
    const { chromium } = await import("playwright-core");
    browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || "msedge" });
  } catch {
    console.log("ACP UI check skipped: Chromium/Edge is unavailable.");
  }
  if (browser) {
    const [, token] = cookie.split("=");
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      storageState: {
        cookies: [{
          name: "ch_session",
          value: token,
          domain: "127.0.0.1",
          path: "/",
          expires: -1,
          httpOnly: true,
          secure: false,
          sameSite: "Lax",
        }],
        origins: [],
      },
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(url);
    const searchInput = page.locator('input[data-rail-search="true"]');
    await searchInput.fill("AGY");
    const sessionRow = page.locator(".paseo-search-row").filter({ hasText: "AGY" }).first();
    await sessionRow.waitFor({ timeout: 15_000 });
    await sessionRow.click();
    await delay(750);
    if (process.env.ACP_UI_DEBUG === "1") {
      console.log("ACP UI workbench:", await page.locator(".workbench").innerText());
    }
    await page.locator(".acp-usage").waitFor({ timeout: 15_000 });
    const configSelect = page.locator(".acp-usage__config select").first();
    await configSelect.waitFor();
    assert.equal(await configSelect.inputValue(), "high");
    const shot = path.resolve(
      root,
      "artifacts/acp-stage2-20261203/console-acp-1440.png",
    );
    await mkdir(path.dirname(shot), { recursive: true });
    await page.screenshot({ path: shot, fullPage: false });
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
    );
    assert.deepEqual(errors, []);
    await context.close();
    await browser.close();
  }

  sse.close();
  hub.stdin.write("shutdown\n");
  const exit = await once(hub, "exit");
  assert.equal(exit[0], 0);
  const released = await fetch(`${url}/api/health`, {
    signal: AbortSignal.timeout(500),
  }).catch(() => null);
  assert.equal(released, null);
  console.log("ACP smoke passed: stream, approval, usage, config and cancellation.");
} finally {
  if (hub && hub.exitCode === null) hub.kill();
  const target = await realpath(temp);
  assert.equal(path.dirname(target), tempBase);
  await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
