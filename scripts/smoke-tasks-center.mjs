import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

const tempBase = await realpath(tmpdir());
const temp = await mkdtemp(path.join(tempBase, "agent-workspace-tasks-center-"));
const children = [];
let browser;

async function freePort() {
  const server = createServer();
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
  for (let attempt = 0; attempt < 80 && child.exitCode === null; attempt++) {
    const response = await fetch(url, { signal: AbortSignal.timeout(1_000) }).catch(
      () => null,
    );
    if (response?.ok) return;
    await delay(100);
  }
  throw new Error(`Fixture did not start: ${url}`);
}

const now = Date.now();
const fixtureTasks = [
  {
    id: "task:v1:turn:A",
    kind: "turn",
    state: "running",
    availability: "reachable",
    provider: "codex",
    hostId: "fixture-host",
    hostName: "Build box",
    conversationId: "thread-alpha",
    nativeId: "turn-alpha",
    startedAt: now - 30_000,
    updatedAt: now - 10_000,
    source: "turn_activity",
    sourceFreshness: "live",
    title: "Release verification",
    allowedActions: [],
  },
  {
    id: "task:v1:turn:B",
    kind: "turn",
    state: "waiting_approval",
    availability: "offline",
    provider: "codex",
    hostId: "fixture-host",
    hostName: "Build box",
    conversationId: "thread-beta",
    nativeId: "turn-beta",
    updatedAt: now - 20_000,
    source: "turn_failure",
    sourceFreshness: "stale",
    errorCode: "approval_timeout",
    title: "Approval requires attention",
    allowedActions: [],
  },
  {
    id: "task:v1:delegation_run:C",
    kind: "delegation_run",
    state: "running",
    availability: "reachable",
    provider: "codex",
    hostId: "fixture-host",
    hostName: "Build box",
    nativeId: "run-gamma",
    updatedAt: now - 30_000,
    source: "delegation_runtime",
    sourceFreshness: "recent",
    title: "Delegated deployment verification",
    allowedActions: [
      {
        id: "cancel_delegation_runtime",
        method: "POST",
        path: "/api/delegations/d1/runtime/r1/cancel",
      },
    ],
  },
  {
    id: "task:v1:turn:D",
    kind: "turn",
    state: "outcome_unknown",
    availability: "unknown",
    provider: null,
    hostId: "fixture-host",
    hostName: "Build box",
    conversationId: "thread-delta",
    nativeId: "turn-delta",
    updatedAt: now - 40_000,
    source: "turn_activity",
    sourceFreshness: "unknown",
    title: "Outcome unavailable",
    allowedActions: [],
  },
];

try {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const username = "tasks-center-smoke";
  const password = randomBytes(24).toString("hex");
  const hub = start("server/dist/index.js", {
    HOST: "127.0.0.1",
    PORT: String(port),
    CODEX_HUB_DATA: temp,
    CODEX_HUB_ADMIN_USER: username,
    CODEX_HUB_ADMIN_PASSWORD: password,
    CODEX_HUB_SECRET: randomBytes(32).toString("hex"),
  });
  await ready(`${url}/api/health`, hub);

  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || "msedge" });
  const setup = await browser.newContext();
  const response = await setup.request.post(`${url}/api/auth/login`, {
    data: { username, password },
  });
  assert.ok(response.ok(), `login: ${response.status()}`);
  const hostResponse = await setup.request.post(`${url}/api/hosts`, {
    data: {
      name: "Build box",
      kind: "ws",
      wsUrl: "ws://127.0.0.1:1",
    },
  });
  assert.ok(hostResponse.ok(), `host: ${hostResponse.status()}`);
  const host = (await hostResponse.json()).host;
  fixtureTasks.forEach((task) => {
    task.hostId = host.id;
    task.hostName = host.name;
  });
  const storageState = await setup.storageState();

  const context = await browser.newContext({
    storageState,
    viewport: { width: 1440, height: 900 },
  });
  await context.addInitScript(() => {
    localStorage.setItem("codex.prefs.locale", "en-US");
  });
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  const errors = [];
  let taskReads = 0;
  let taskWrites = 0;
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => {
    const pathname = new URL(request.url()).pathname;
    if (pathname !== "/api/tasks") return;
    if (request.method() === "GET") taskReads += 1;
    else taskWrites += 1;
  });
  await page.route("**/api/tasks?*", async (route) => {
    if (route.request().method() !== "GET") {
      await route.abort();
      return;
    }
    taskReads += 1;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        tasks: fixtureTasks,
        nextCursor: null,
        generatedAt: Date.now(),
      }),
    });
  });

  await page.goto(url);
  await page.locator('.activity-bar button[data-activity-id="orchestrate"]').click();
  const tasksButton = page.locator(
    '[data-activity-canvas="orchestrate"] button[aria-label="Tasks"]',
  );
  await tasksButton.waitFor();
  await tasksButton.click();

  const dialog = page.getByRole("dialog", { name: "Task center" });
  await dialog.waitFor();
  await dialog.getByText("4 total · 4 loaded", { exact: true }).waitFor();
  assert.equal(await dialog.locator(".tasks-row").count(), 4);
  const rowActions = dialog.locator(".tasks-list .tasks-row-actions button");
  assert.deepEqual(
    (await rowActions.allInnerTexts()).map((label) => label.trim()).sort(),
    [
      "Open approval inbox",
      "Show operations",
      "Show operations",
      "Show operations",
      "Show operations",
      "Stop",
    ],
    "rows must expose only the server-backed stop action and local disclosures",
  );
  await dialog.getByText(/Source: Delegation runtime/).waitFor();

  await dialog.getByRole("button", { name: /Needs approval/ }).click();
  assert.equal(await dialog.locator(".tasks-row").count(), 1);
  await dialog.locator(".task-availability--offline").waitFor();

  await dialog.getByRole("button", { name: /Outcome unknown/ }).click();
  assert.equal(await dialog.locator(".tasks-row").count(), 1);
  assert.equal(await dialog.getByText(/retry/i).count(), 0);
  assert.equal(await dialog.locator(".task-availability--unknown").count(), 1);

  await dialog.getByRole("button", { name: /^All / }).click();
  await dialog.getByRole("combobox", { name: "Kind" }).selectOption("delegation_run");
  assert.equal(await dialog.locator(".tasks-row").count(), 1);
  await dialog.getByText("Delegated deployment verification", { exact: true }).waitFor();
  await dialog.getByRole("combobox", { name: "Host" }).selectOption(host.id);

  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    true,
  );
  await page.evaluate(() => {
    document.documentElement.dataset.theme = "dark";
  });
  await delay(50);
  if (process.env.TASKS_CENTER_SCREENSHOTS) {
    await mkdir(process.env.TASKS_CENTER_SCREENSHOTS, { recursive: true });
    await page.screenshot({
      path: path.join(process.env.TASKS_CENTER_SCREENSHOTS, "tasks-center-1440-dark.png"),
    });
  }

  await page.evaluate(() => {
    document.documentElement.dataset.theme = "light";
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await delay(100);
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    true,
    "task center must not scroll horizontally at 390px",
  );
  if (process.env.TASKS_CENTER_SCREENSHOTS) {
    await page.screenshot({
      path: path.join(process.env.TASKS_CENTER_SCREENSHOTS, "tasks-center-390-light.png"),
    });
  }

  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  await delay(50);
  assert.equal(
    await tasksButton.evaluate((element) => element === document.activeElement),
    true,
    "Escape must return focus to the Tasks center entry",
  );

  assert.ok(taskReads > 0, "expected the Tasks center to read GET /api/tasks");
  assert.equal(taskWrites, 0, "Tasks center must not write task state");
  assert.deepEqual(errors, []);
  console.log("Tasks center smoke passed at 1440px dark and 390px light.");
  await context.close();
} finally {
  await browser?.close();
  await Promise.all(
    children.map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }),
  );
  const target = await realpath(temp);
  assert.equal(path.dirname(target), tempBase);
  assert.match(path.basename(target), /^agent-workspace-tasks-center-/);
  await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
