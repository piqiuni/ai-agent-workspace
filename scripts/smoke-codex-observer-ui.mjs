import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

const base = await realpath(tmpdir());
const temp = await mkdtemp(path.join(base, "codex-observer-ui-"));
const children = [];
let browser;
async function port() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const value = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return value;
}
function start(entry, env, ipc = false) {
  const child = spawn(process.execPath, [entry], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "inherit", "inherit", ...(ipc ? ["ipc"] : [])],
    windowsHide: true,
  });
  children.push(child);
  return child;
}
async function ready(url, child) {
  for (let i = 0; i < 80 && child.exitCode === null; i++) {
    if ((await fetch(url).catch(() => null))?.ok) return;
    await delay(100);
  }
  throw new Error(`fixture not ready: ${url}`);
}
async function clickSessionAction(page, name) {
  await page.getByRole("button", { name: "More session actions", exact: true }).click();
  const menu = page.locator("#session-actions-menu");
  await menu.waitFor();
  await menu.getByRole("button", { name, exact: true }).click();
  await menu.waitFor({ state: "detached" });
}
try {
  const hubPort = await port();
  const fixturePort = await port();
  const fixture = start("scripts/fixtures/resource-baseline-app-server.mjs", {
    RESOURCE_BASELINE_FIXTURE_PORT: String(fixturePort),
    RESOURCE_BASELINE_CODEX_HOME: temp,
  }, true);
  const user = "observer-smoke";
  const password = "observer-smoke-password";
  const hub = start("server/dist/index.js", { HOST: "127.0.0.1", PORT: String(hubPort), CODEX_HUB_DATA: temp, CODEX_HUB_ADMIN_USER: user, CODEX_HUB_ADMIN_PASSWORD: password, CODEX_HUB_SECRET: "observer-smoke-secret" });
  await Promise.all([ready(`http://127.0.0.1:${hubPort}/api/health`, hub), ready(`http://127.0.0.1:${fixturePort}/readyz`, fixture)]);
  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || "msedge" });
  const setup = await browser.newContext();
  const request = setup.request;
  const post = async (p, data) => {
    const response = await request.post(`http://127.0.0.1:${hubPort}${p}`, { data });
    assert.ok(response.ok(), `${p}: ${response.status()}`);
    return response.json();
  };
  await post("/api/auth/login", { username: user, password });
  const { host } = await post("/api/hosts", { name: "Codex observer fixture", kind: "ws", wsUrl: `ws://127.0.0.1:${fixturePort}` });
  const storageState = await setup.storageState();
  const origin = `http://127.0.0.1:${hubPort}`;
  storageState.origins = [
    ...storageState.origins.filter((entry) => entry.origin !== origin),
    {
      origin,
      localStorage: [{ name: "codex.prefs.locale", value: "en-US" }],
    },
  ];
  const context = await browser.newContext({
    storageState,
    viewport: { width: 1440, height: 900 },
  });
  const page = await context.newPage();
  let writes = 0;
  await page.route("**/api/**", async (route) => {
    if (["POST", "PUT", "PATCH", "DELETE"].includes(route.request().method())) writes++;
    await route.continue();
  });
  await page.goto(`http://127.0.0.1:${hubPort}`);
  await page.locator(".workbench-empty").waitFor();
  const rail = page.locator(".rail:not(.rail--drawer)");
  const searchInput = rail.locator('input[data-rail-search="true"]');
  await searchInput.fill("Resource baseline conversation");
  await rail
    .locator('button.paseo-search-row[title="Resource baseline conversation"]')
    .click();
  await searchInput.fill("");
  await page.waitForTimeout(500);
  writes = 0;
  await clickSessionAction(page, "Show activity");
  await page.getByLabel("Codex activity").waitFor();
  fixture.send({ type: "observer-push" });
  await page.locator(".codex-observer__list li").first().waitFor();
  assert.equal(writes, 0);

  await clickSessionAction(page, "Hide activity");
  const cursorEpoch = "123e4567-e89b-12d3-a456-426614174000";
  const observerDescriptor = (replayStatus) => ({
    hostId: host.id,
    descriptor: {
      version: "codex-app-server.v2",
      readMethods: ["initialize", "thread/list", "thread/read", "thread/loaded/list"],
      observedNotifications: ["turn/started", "turn/completed", "item/started", "item/completed"],
      writeMethods: ["thread/start", "thread/fork", "turn/start", "turn/interrupt"],
      observationMode: "read_only",
    },
    replay: "bounded",
    replayCapacity: 200,
    cursorScope: "host-connection",
    replayStatus,
  });
  const cursorEvent = {
    protocol: "codex-app-server.v2",
    kind: "turn",
    method: "turn/completed",
    threadId: "b24d3482-899d-4d1c-81b6-b2da92831d21",
    turnId: "synthetic-replayed-turn",
    itemId: null,
    status: "completed",
    itemType: null,
    errorCode: null,
    error: null,
    at: Date.now(),
  };
  const sseFrame = (event, data, id) =>
    `${id ? `id: ${id}\n` : ""}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  let observerRequests = 0;
  let resumedFrom = null;
  await page.route("**/api/hosts/*/codex/observer**", async (route) => {
    observerRequests += 1;
    const body = observerRequests === 1
      ? sseFrame("observer-descriptor", observerDescriptor("initial"))
        + sseFrame("codex-observed", cursorEvent, `${cursorEpoch}:1`)
      : sseFrame("observer-descriptor", observerDescriptor("reset"))
        + sseFrame("observer-reset", { reason: "buffer_overrun" }, `${cursorEpoch}:2`);
    if (observerRequests === 2) {
      resumedFrom = route.request().headers()["last-event-id"] ?? null;
    }
    await route.fulfill({
      status: 200,
      headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
      body,
    });
  });
  await clickSessionAction(page, "Show activity");
  await page.locator(".codex-observer__list li").first().waitFor();
  await page.getByText("Recent observer history expired; live activity will appear here.").waitFor();
  assert.equal(observerRequests >= 2, true, "observer should reconnect after the synthetic stream ends");
  assert.equal(resumedFrom, `${cursorEpoch}:1`, "reconnect should send the last observed cursor");
  assert.equal(await page.locator(".codex-observer__list").count(), 0, "history reset should clear stale activity");
  assert.equal(await page.getByText("history gap").count(), 1);
  assert.equal(writes, 0);

  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  }
  await page.close();
  await context.close();
  await setup.close();
  console.log("Codex observer UI smoke passed at 1440px and 390px, including replay reset recovery.");
} finally {
  await browser?.close();
  await Promise.all(children.map(async (child) => { if (child.exitCode === null) { child.kill(); await once(child, "exit"); } }));
  await rm(await realpath(temp), { recursive: true, force: true });
}
