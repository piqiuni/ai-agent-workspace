import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

const snapshotDir = process.env.SMOKE_SNAPSHOT_DIR;
const tempBase = await realpath(tmpdir());
const temp = await mkdtemp(path.join(tempBase, "agent-workspace-stream-smoke-"));
const children = [];
let browser;
let streamServer;

async function freePort() {
  const server = createTcpServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function start(entry, env) {
  const child = spawn(process.execPath, [entry], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "inherit", "inherit"],
    windowsHide: true,
  });
  children.push(child);
  return child;
}

async function ready(url, child) {
  for (let attempt = 0; attempt < 400 && child.exitCode === null; attempt++) {
    const response = await fetch(url, { signal: AbortSignal.timeout(1_000) }).catch(() => null);
    if (response?.ok) return;
    await delay(100);
  }
  throw new Error(`Fixture did not start: ${url}`);
}

async function snapshot(page, name) {
  if (!snapshotDir) return;
  await mkdir(snapshotDir, { recursive: true });
  await page.screenshot({ path: path.join(snapshotDir, `${name}.png`) });
}

function session(hostId, id, title, updatedAt, refresh) {
  return {
    id,
    hostId,
    title,
    cwd: "/work/alpha",
    nativeProjectId: null,
    projectId: null,
    source: null,
    updatedAt,
    createdAt: updatedAt - 60_000,
    status: "idle",
    model: "fixture-model",
    reasoningEffort: null,
    preview: `index-refresh-${refresh}`,
    liveOwner: null,
    ownership: "hub-owned",
    provider: "codex",
    nativeId: id,
  };
}

function turnsFor(id) {
  const base = id === "session-a" ? 1_000 : 2_000;
  return [
    {
      id: `${id}-turn-1`,
      status: "completed",
      startedAt: base,
      completedAt: base + 10,
      items: [
        {
          id: `${id}-item-1`,
          type: "userMessage",
          text: `${id} first fixture message`,
        },
      ],
    },
    {
      id: `${id}-turn-2`,
      status: "completed",
      startedAt: base + 20,
      completedAt: base + 30,
      items: [
        {
          id: `${id}-item-2`,
          type: "agentMessage",
          text: `${id} second fixture message`,
        },
      ],
    },
  ];
}

try {
  const hubPort = await freePort();
  const streamPort = await freePort();
  const url = `http://127.0.0.1:${hubPort}`;
  const username = "session-stream-smoke";
  const password = randomBytes(24).toString("hex");
  const hub = start("server/dist/index.js", {
    HOST: "127.0.0.1",
    PORT: String(hubPort),
    CODEX_HUB_DATA: temp,
    CODEX_HUB_ADMIN_USER: username,
    CODEX_HUB_ADMIN_PASSWORD: password,
    CODEX_HUB_SECRET: randomBytes(32).toString("hex"),
  });
  await ready(`${url}/api/health`, hub);

  // A real incremental SSE fixture. Playwright cannot stream a fulfilled body,
  // so the stream requests are re-pointed at this server and stay open.
  const streamOpens = [];
  const streamCloses = [];
  streamServer = createHttpServer((request, response) => {
    const sessionId = new URL(request.url ?? "/", "http://127.0.0.1").searchParams.get(
      "session",
    );
    const entry = { sessionId, at: Date.now() };
    streamOpens.push(entry);
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "access-control-allow-origin": "*",
    });
    const now = Date.now();
    response.write(
      `event: snapshot\ndata: ${JSON.stringify({
        session: session("fixture", sessionId ?? "unknown", `Fixture ${sessionId}`, now, 0),
        turns: turnsFor(sessionId ?? "unknown"),
      })}\n\n`,
    );
    const keepAlive = setInterval(() => {
      try {
        response.write(": keep-alive\n\n");
      } catch {
        /* socket already closed */
      }
    }, 2_000);
    request.on("close", () => {
      clearInterval(keepAlive);
      streamCloses.push(sessionId);
    });
  });
  streamServer.listen(streamPort, "127.0.0.1");
  await once(streamServer, "listening");

  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || "msedge" });
  const setup = await browser.newContext();
  const login = await setup.request.post(`${url}/api/auth/login`, {
    data: { username, password },
  });
  assert.ok(login.ok(), `login: ${login.status()}`);
  const me = await setup.request.get(`${url}/api/me`);
  assert.ok(me.ok(), `me: ${me.status()}`);
  const userId = (await me.json()).user.id;
  const hostResponse = await setup.request.post(`${url}/api/hosts`, {
    data: { name: "Stream fixture", kind: "ws", wsUrl: "ws://127.0.0.1:9" },
  });
  assert.ok(hostResponse.ok(), `host: ${hostResponse.status()}`);
  const hostId = (await hostResponse.json()).host.id;
  const storageState = await setup.storageState();
  storageState.origins = [
    ...storageState.origins.filter((entry) => entry.origin !== url),
    {
      origin: url,
      localStorage: [{ name: "codex.prefs.locale", value: "en-US" }],
    },
  ];

  const context = await browser.newContext({
    storageState,
    viewport: { width: 1440, height: 900 },
  });
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));

  let indexRefreshes = 0;
  const sessions = [
    session(hostId, "session-a", "Alpha session", Date.now(), 0),
    session(hostId, "session-b", "Beta session", Date.now() - 30_000, 0),
  ];
  const respondWithIndex = async (route) => {
    indexRefreshes += 1;
    const rows = sessions.map((entry) => ({
      ...entry,
      updatedAt: entry.updatedAt + indexRefreshes,
      preview: `index-refresh-${indexRefreshes}`,
    }));
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ sessions: rows, warnings: [] }),
    });
  };
  await page.route("**/api/sessions*", async (route) => {
    const requestUrl = new URL(route.request().url());
    if (route.request().method() !== "GET" || requestUrl.pathname !== "/api/sessions") {
      await route.fallback();
      return;
    }
    await respondWithIndex(route);
  });
  await page.route("**/api/hosts/*/sessions", async (route) => {
    if (route.request().method() !== "GET") {
      await route.fallback();
      return;
    }
    await respondWithIndex(route);
  });
  await page.route("**/api/hosts/*/sessions/*/stream", async (route) => {
    const requestUrl = new URL(route.request().url());
    const sessionId = decodeURIComponent(requestUrl.pathname.split("/")[5] ?? "");
    await route.continue({
      url: `http://127.0.0.1:${streamPort}/stream?session=${encodeURIComponent(sessionId)}`,
    });
  });

  await page.goto(url);
  await page.locator(".workbench-empty").waitFor();
  const rail = page.locator(".rail:not(.rail--drawer)");
  await rail.locator(".paseo-unmanaged__toggle").first().click();
  await rail.locator('.paseo-workspace--unmanaged .paseo-workspace__main').first().click();
  await page.locator(".transcript-frame").waitFor();
  assert.equal(await page.locator(".transcript-empty").count(), 0, "transcript is present");
  assert.equal(await page.locator(".turn").count(), 2, "snapshot turns are rendered");
  await delay(1_200);
  assert.equal(streamOpens.length, 1, `one SSE connection for Alpha (got ${streamOpens.length})`);
  assert.deepEqual(
    streamOpens.map((entry) => entry.sessionId),
    ["session-a"],
    "the single connection belongs to the selected session",
  );

  // Watch through the window where the old loop used to reset the store.
  let emptyFrames = 0;
  for (let sample = 0; sample < 20; sample++) {
    emptyFrames += await page.locator(".transcript-empty").count();
    await delay(50);
  }
  assert.equal(emptyFrames, 0, "the transcript never flashes back to the empty state");
  assert.equal(streamOpens.length, 1, "metadata refresh did not reconnect");
  await page.locator('[data-workspace-history-trigger="true"]').click();
  await page
    .locator('.workspace-history__row[data-history-session-id="session-a"] .workspace-history__main')
    .click();
  await delay(400);
  assert.equal(streamOpens.length, 1, "re-selecting the same session is a no-op");
  assert.equal(await page.locator(".transcript-frame").count(), 1);
  await snapshot(page, "alpha-open-1440");

  // A 220ms search debounce reloads the index twice; the open stream must live
  // through both responses.
  const search = rail.locator('input[data-rail-search="true"]');
  await search.fill("no-such-session");
  await delay(700);
  assert.equal(await page.locator(".transcript-frame").count(), 1, "search kept the transcript");
  assert.equal(await page.locator(".turn").count(), 2, "search kept the turns");
  assert.equal(streamOpens.length, 1, "search refresh did not reconnect");
  await search.fill("");
  await delay(700);
  assert.equal(await page.locator(".transcript-frame").count(), 1, "clearing search kept the transcript");
  assert.equal(streamOpens.length, 1, "second index refresh did not reconnect");
  await snapshot(page, "alpha-after-refresh-1440");

  await page.locator('[data-workspace-history-trigger="true"]').click();
  await page
    .locator('.workspace-history__row[data-history-session-id="session-b"] .workspace-history__main')
    .click();
  await page.locator("#turn-session-b-turn-1").waitFor();
  await page.locator(".transcript-frame").waitFor();
  await delay(500);
  assert.equal(streamOpens.length, 2, "tab switch opens one new stream");
  assert.deepEqual(streamOpens.map((entry) => entry.sessionId), ["session-a", "session-b"]);
  assert.equal(streamCloses.includes("session-a"), true, "switching closes the old stream");
  await snapshot(page, "beta-open-1440");

  await page.locator(".workspace-tab.is-active .workspace-tab__close").click();
  await delay(500);
  assert.equal(streamCloses.includes("session-b"), true, "closing the tab closed its stream");
  assert.equal(
    await page.locator(".workspace-tab.is-active").filter({ hasText: "Fixture session-a" }).count(),
    1,
    "closing Beta falls back to the live Alpha tab",
  );
  assert.equal(streamOpens.length, 3, "the fallback tab opens exactly one stream");
  assert.equal(streamOpens.at(-1)?.sessionId, "session-a");
  assert.equal(await page.locator(".transcript-frame").count(), 1, "the fallback transcript is rendered");

  await page.keyboard.press("Alt+Shift+T");
  await page
    .locator(".workspace-tab.is-active")
    .filter({ hasText: "Fixture session-b" })
    .waitFor();
  await page.locator(".transcript-frame").waitFor();
  await delay(700);
  assert.equal(streamOpens.length, 4, "reopening the tab opens exactly one stream");
  assert.equal(streamOpens.at(-1)?.sessionId, "session-b");
  await snapshot(page, "beta-reopened-1440");

  assert.equal(await page.locator(".transcript-empty").count(), 0);
  assert.deepEqual(errors, []);
  console.log(
    `Session stream smoke passed: opens=${streamOpens.length}, closes=${streamCloses.length}, indexRefreshes=${indexRefreshes}.`,
  );
} finally {
  await browser?.close();
  if (streamServer) {
    streamServer.closeAllConnections?.();
    await new Promise((resolve) => streamServer.close(resolve));
  }
  await Promise.all(children.map(async (child) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.kill();
    await exited;
  }));
  const target = await realpath(temp);
  assert.equal(path.dirname(target), tempBase);
  assert.match(path.basename(target), /^agent-workspace-stream-smoke-/);
  await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
