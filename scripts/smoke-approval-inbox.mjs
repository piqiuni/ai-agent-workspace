import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import http from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";
import { WebSocketServer } from "ws";

const tempBase = await realpath(tmpdir());
const temp = await mkdtemp(path.join(tempBase, "agent-workspace-approval-inbox-"));
const children = [];
let browser;
let reconnectFixture;

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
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
  for (let attempt = 0; attempt < 80 && child.exitCode === null; attempt++) {
    const response = await fetch(url, { signal: AbortSignal.timeout(1_000) }).catch(() => null);
    if (response?.ok) return;
    await delay(100);
  }
  throw new Error(`Fixture did not start: ${url}`);
}

async function startReconnectFixture() {
  const server = http.createServer((request, response) => {
    if (request.url === "/readyz") {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("ready\n");
      return;
    }
    response.writeHead(404);
    response.end();
  });
  const sockets = new WebSocketServer({ server });
  sockets.on("connection", (socket) => {
    socket.on("message", (raw) => {
      let message;
      try {
        message = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (message.id === undefined || typeof message.method !== "string") return;
      let result = {};
      if (message.method === "initialize") {
        result = { userAgent: "Codex Desktop/0.172.0 (reconnect fixture)", codexHome: temp };
      } else if (message.method === "thread/list") {
        result = { data: [], nextCursor: null };
      } else if (message.method === "thread/loaded/list") {
        result = { data: [] };
      }
      socket.send(JSON.stringify({ id: message.id, result }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    port: server.address().port,
    drop() {
      for (const socket of sockets.clients) {
        socket.close(1011, "reconnect fixture dropped");
      }
    },
    close() {
      sockets.close();
      server.close();
    },
  };
}

async function verifyInbox(
  browser,
  url,
  storageState,
  hostId,
  width,
  fixture,
  reconnectFixture,
  reconnectHostId,
  unavailableHostId,
) {
  const context = await browser.newContext({
    storageState,
    viewport: { width, height: width === 390 ? 844 : 900 },
  });
  // The product defaults to zh-CN; these assertions target the en-US catalog.
  await context.addInitScript(() => {
    localStorage.setItem("codex.prefs.locale", "en-US");
  });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(12_000);
    const errors = [];
    let decisionPosts = 0;
    let reconnectProbes = 0;
    let unavailableProbes = 0;
    let sessionIndexGets = 0;
    let hostHistoryRequests = 0;
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("request", (request) => {
      const pathname = new URL(request.url()).pathname;
      if (
        request.method() === "POST" &&
        (/\/approvals\/[^/]+$/.test(pathname) || /\/requests\/[^/]+$/.test(pathname))
      ) {
        decisionPosts += 1;
      }
      if (
        request.method() === "POST" &&
        pathname === `/api/hosts/${reconnectHostId}/probe`
      ) {
        reconnectProbes += 1;
      }
      if (
        request.method() === "POST" &&
        pathname === `/api/hosts/${unavailableHostId}/probe`
      ) {
        unavailableProbes += 1;
      }
      if (request.method() === "GET" && pathname === "/api/sessions") {
        sessionIndexGets += 1;
      }
      if (request.method() === "GET" && pathname === "/api/hosts/events") {
        hostHistoryRequests += 1;
      }
    });
    await page.goto(url);

    if (width === 390) {
      // The compact header owns the drawer trigger on mobile.
      await page.locator(".workspace-header button.workspace-header__rail").click();
    }
    const railRegion = page.locator(
      width === 390 ? "aside.rail--drawer" : "aside.rail:not(.rail--drawer)",
    );
    const railWorkspace = railRegion
      .locator('.paseo-workspace[data-managed="true"] .paseo-workspace__main')
      .filter({ hasText: "Approval inbox fixture" });
    await railWorkspace.waitFor();
    assert.equal(await railWorkspace.count(), 1, "expected one managed workspace in the Paseo rail");
    await railWorkspace.click();
    await page.getByRole("textbox", { name: "Message", exact: true }).waitFor();
    fixture.send({ type: "observer-push" });
    fixture.send({ type: "observer-running" });
    await delay(150);

    const openInbox = async () => {
      // The inbox lives in the 48px Activity Bar on desktop and the Mobile Tab
      // Bar below 768px; its label gains a count suffix while attention items exist.
      const selector =
        width === 390
          ? '.mobile-tab-bar button[aria-label^="Approval inbox"]'
          : '.activity-bar button[aria-label^="Approval inbox"]';
      await page.locator(selector).click();
    };

    await openInbox();

    const dialog = page.getByRole("dialog", { name: "Approval inbox" });
    await dialog.waitFor();
    await dialog.getByText(/not a message inbox or task queue/i).waitFor();
    const activitySection = dialog
      .locator(".approval-inbox-section")
      .filter({ hasText: "Turn activity" });
    await activitySection.waitFor();
    await activitySection.getByText("1 running", { exact: true }).first().waitFor();
    const activityRows = activitySection.locator(".approval-inbox-row");
    assert.equal(
      await activityRows.filter({ hasText: "Completed" }).count(),
      1,
      "expected one explicit successful turn in activity",
    );
    assert.equal(
      await activityRows.filter({ hasText: "Running" }).count(),
      1,
      "expected one explicitly started turn in activity",
    );
    assert.equal(
      await activitySection
        .getByRole("button", { name: /^Open Codex fixture activity session/ })
        .count(),
      2,
      "expected both activity rows to route into the existing session",
    );
    await dialog.getByText(/approval status is unknown/i).first().waitFor();
    assert.equal(await dialog.getByText("No pending approvals", { exact: true }).count(), 0);
    await dialog.getByRole("button", { name: "Close approval inbox" }).click();
    await dialog.waitFor({ state: "detached" });

    reconnectFixture.drop();
    await delay(400);
    await openInbox();
    await dialog.waitFor();
    const reconnectRow = dialog
      .locator(".approval-inbox-row")
      .filter({ hasText: "Recoverable fixture" })
      .first();
    await reconnectRow.waitFor();
    const reconnectButton = reconnectRow.getByRole("button", {
      name: "Reconnect Recoverable fixture",
    });
    await reconnectButton.waitFor();
    assert.equal(
      await dialog.getByRole("button", { name: "Reconnect Recoverable fixture" }).count(),
      1,
      "expected only the newest unresolved failure row to offer reconnect",
    );
    reconnectProbes = 0;
    sessionIndexGets = 0;
    hostHistoryRequests = 0;
    let staleHistoryCaptured = 0;
    let releaseStaleCapture = () => {};
    const staleCaptureReady = new Promise((resolve) => {
      releaseStaleCapture = resolve;
    });
    await page.route("**/api/hosts/events*", async (route) => {
      if (staleHistoryCaptured > 0) {
        await route.continue();
        return;
      }
      staleHistoryCaptured += 1;
      const stale = await route.fetch();
      releaseStaleCapture();
      await delay(900);
      await route.fulfill({ response: stale });
    });
    await dialog.getByRole("button", { name: "Refresh approvals" }).click();
    await Promise.race([
      staleCaptureReady,
      delay(5_000).then(() => {
        throw new Error("expected a Host history request before reconnecting");
      }),
    ]);
    await reconnectButton.click();
    await dialog.getByText("Host reconnected").waitFor();
    assert.equal(reconnectProbes, 1);
    await Promise.race([
      (async () => {
        while (hostHistoryRequests < 2) await delay(20);
      })(),
      delay(5_000).then(() => {
        throw new Error("expected a coalesced Host history refresh after the probe finished mid-scan");
      }),
    ]);
    await dialog
      .locator(".approval-inbox-row")
      .filter({ hasText: "Recoverable fixture" })
      .filter({ hasText: "Recovered" })
      .first()
      .waitFor();
    await page.unroute("**/api/hosts/events*");
    await reconnectButton.waitFor({ state: "detached" });
    assert.equal(
      await dialog
        .getByRole("button", { name: "Reconnect Recoverable fixture" })
        .count(),
      0,
    );
    await delay(300);
    assert.ok(sessionIndexGets > 0, "expected a session index reload after reconnect");

    unavailableProbes = 0;
    sessionIndexGets = 0;
    const unavailableRow = dialog
      .locator(".approval-inbox-row")
      .filter({ hasText: "Unavailable fixture" })
      .first();
    await unavailableRow.waitFor();
    await unavailableRow
      .getByRole("button", { name: /^Reconnect Unavailable fixture/ })
      .click();
    await dialog.getByText("Host is still unreachable").waitFor();
    assert.equal(unavailableProbes, 1);
    await delay(200);
    assert.equal(sessionIndexGets, 0, "failed reconnect must not reload the session index");
    await dialog.getByRole("button", { name: "Close approval inbox" }).click();
    await dialog.waitFor({ state: "detached" });

    fixture.send({
      type: "approval-fixture",
      action: "publish",
      id: 600 + width,
      reason: "Fixture approval for inbox",
    });
    fixture.send({
      type: "approval-fixture",
      action: "publish",
      id: 700 + width,
      method: "item/tool/requestUserInput",
      reason: "Fixture read-only request",
    });

    await page.reload();
    await page.locator(".workbench-empty").waitFor().catch(async (error) => {
      console.error(await page.locator("body").innerText());
      await page.screenshot({ path: path.resolve(".artifacts/approval-inbox-reload-failure.png"), fullPage: true });
      throw error;
    });
    await openInbox();
    await dialog.waitFor();
    const rows = dialog.locator(".approval-inbox-actionable .approval-inbox-row");
    await rows.first().waitFor();
    assert.equal(await rows.count(), 2);
    const approvalRow = rows.filter({ hasText: "Fixture approval for inbox" });
    const otherRow = rows.filter({ hasText: "item/tool/requestUserInput" });
    assert.equal(await approvalRow.count(), 1);
    assert.equal(await otherRow.count(), 1);
    await dialog.locator('[data-approval-filter="approvals"]').click();
    assert.equal(await approvalRow.count(), 1);
    assert.equal(
      await dialog.locator(".approval-inbox-section").count(),
      0,
      "approval filter should not render unrelated attention sections",
    );
    await dialog.locator('[data-approval-filter="failures"]').click();
    assert.equal(await approvalRow.count(), 0);
    await dialog.locator('[data-approval-filter="all"]').click();
    await approvalRow.waitFor();
    assert.match(await approvalRow.textContent(), /Command/);
    assert.match(await approvalRow.textContent(), /Codex fixture/);
    assert.match(await otherRow.textContent(), /Input/);
    assert.match(await otherRow.textContent(), /item\/tool\/requestUserInput/);
    assert.match(await otherRow.getAttribute("title") ?? "", /thread /);
    assert.match(await otherRow.textContent(), /Codex fixture/);
    assert.ok(await otherRow.getByRole("button", { name: /^Open Codex fixture session/ }).count());

    await page.route("**/api/hosts", (route) => route.abort());
    await dialog.getByRole("button", { name: "Refresh approvals" }).click();
    await dialog.getByText("Approval status is unavailable").waitFor();
    assert.equal(await dialog.locator(".approval-inbox-actionable .approval-inbox-row").count(), 0);
    assert.equal(await dialog.getByText("No pending approvals", { exact: true }).count(), 0);
    await page.unroute("**/api/hosts");
    await dialog.getByRole("button", { name: "Refresh approvals" }).click();
    await approvalRow.waitFor();

    await otherRow.getByRole("button", { name: /^Open Codex fixture session/ }).click();
    await dialog.waitFor({ state: "detached" });
    await page.getByRole("textbox", { name: "Message", exact: true }).waitFor();
    await openInbox();
    await dialog.waitFor();
    const reopenedApprovalRow = dialog
      .locator(".approval-inbox-row")
      .filter({ hasText: "Fixture approval for inbox" });
    await reopenedApprovalRow
      .getByRole("button", { name: /^Open Codex fixture session/ })
      .click();
    await dialog.waitFor({ state: "detached" });
    await page.getByRole("textbox", { name: "Message", exact: true }).waitFor();
    assert.equal(decisionPosts, 0);
    assert.equal(reconnectProbes, 1);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
    fixture.send({
      type: "approval-fixture",
      action: "resolve",
      id: 600 + width,
    });
    fixture.send({
      type: "approval-fixture",
      action: "resolve",
      id: 700 + width,
    });
    console.log(`Approval inbox passed at ${width}px.`);
  } finally {
    await context.close();
  }
}

try {
  const hubPort = await freePort();
  const url = `http://127.0.0.1:${hubPort}`;
  const fixturePort = await freePort();
  // Projects mode only renders sessions mapped to an imported Logical Project,
  // so seed the fixture workspace instead of relying on another checkout's rows.
  const fixtureWorkspace = path.join(temp, "fixture-workspace");
  reconnectFixture = await startReconnectFixture();
  const fixture = start("scripts/fixtures/resource-baseline-app-server.mjs", {
    RESOURCE_BASELINE_FIXTURE_PORT: String(fixturePort),
    RESOURCE_BASELINE_CODEX_HOME: temp,
    RESOURCE_BASELINE_FIXTURE_WORKSPACE: fixtureWorkspace,
  }, true);
  const username = "approval-inbox-smoke";
  const password = randomBytes(24).toString("hex");
  const hub = start("server/dist/index.js", {
    HOST: "127.0.0.1",
    PORT: String(hubPort),
    CODEX_HUB_DATA: temp,
    CODEX_HUB_ADMIN_USER: username,
    CODEX_HUB_ADMIN_PASSWORD: password,
    CODEX_HUB_SECRET: randomBytes(32).toString("hex"),
  });
  await Promise.all([
    ready(`${url}/api/health`, hub),
    ready(`http://127.0.0.1:${fixturePort}/readyz`, fixture),
  ]);

  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || "msedge" });
  const setup = await browser.newContext();
  const post = async (pathname, data) => {
    const response = await setup.request.post(`${url}${pathname}`, { data });
    assert.ok(response.ok(), `${pathname}: ${response.status()}`);
    return response.json();
  };
  await post("/api/auth/login", { username, password });
  const { host } = await post("/api/hosts", {
    name: "Codex fixture",
    kind: "ws",
    wsUrl: `ws://127.0.0.1:${fixturePort}`,
  });
  await post("/api/projects/import", {
    name: "Approval inbox fixture",
    workspaces: [{ hostId: host.id, cwd: fixtureWorkspace }],
  });
  const { host: unavailableHost } = await post("/api/hosts", {
    name: "Unavailable fixture with a deliberately long host label",
    kind: "ws",
    wsUrl: "ws://127.0.0.1:1",
  });
  await post(`/api/hosts/${unavailableHost.id}/probe`, {});
  const { host: reconnectHost } = await post("/api/hosts", {
    name: "Recoverable fixture",
    kind: "ws",
    wsUrl: `ws://127.0.0.1:${reconnectFixture.port}`,
  });
  await post(`/api/hosts/${reconnectHost.id}/probe`, {});
  const storageState = await setup.storageState();

  await verifyInbox(
    browser,
    url,
    storageState,
    host.id,
    1440,
    fixture,
    reconnectFixture,
    reconnectHost.id,
    unavailableHost.id,
  );
  await verifyInbox(
    browser,
    url,
    storageState,
    host.id,
    390,
    fixture,
    reconnectFixture,
    reconnectHost.id,
    unavailableHost.id,
  );
} finally {
  await browser?.close();
  reconnectFixture?.close();
  await Promise.all(children.map(async (child) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.kill();
    await exited;
  }));
  const target = await realpath(temp);
  assert.equal(path.dirname(target), tempBase);
  assert.match(path.basename(target), /^agent-workspace-approval-inbox-/);
  await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
