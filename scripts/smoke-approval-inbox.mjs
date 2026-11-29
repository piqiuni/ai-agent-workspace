import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

const tempBase = await realpath(tmpdir());
const temp = await mkdtemp(path.join(tempBase, "agent-workspace-approval-inbox-"));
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

async function verifyInbox(browser, url, storageState, hostId, width, fixture) {
  const context = await browser.newContext({
    storageState,
    viewport: { width, height: width === 390 ? 844 : 900 },
  });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(12_000);
    const errors = [];
    let decisionPosts = 0;
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("request", (request) => {
      const pathname = new URL(request.url()).pathname;
      if (
        request.method() === "POST" &&
        (/\/approvals\/[^/]+$/.test(pathname) || /\/requests\/[^/]+$/.test(pathname))
      ) {
        decisionPosts += 1;
      }
    });
    await page.goto(url);

    const workbench = page.locator(".workbench");
    if (width === 390) {
      await workbench.getByRole("button", { name: "Open session list" }).click();
    }
    await page.getByRole("button", { name: /^Resource baseline conversation/ }).click();
    await page.getByRole("textbox", { name: "Message", exact: true }).waitFor();

    const openInbox = async () => {
      if (width === 390) {
        if (await page.locator(".rail--drawer").count() === 0) {
          await workbench.getByRole("button", { name: "Open session list" }).click();
          await page.locator(".rail--drawer").waitFor();
        }
        await page.locator('.rail--drawer button[aria-label="Approval inbox"]').click();
        return;
      }
      await page.locator('.rail-top button[aria-label="Approval inbox"]').click();
    };

    await openInbox();

    const dialog = page.getByRole("dialog", { name: "Approval inbox" });
    await dialog.waitFor();
    await dialog.getByText(/approval status is unknown\./).first().waitFor();
    assert.equal(await dialog.getByText("No pending approvals", { exact: true }).count(), 0);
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
    await page.locator(".workbench-empty").waitFor();
    await openInbox();
    await dialog.waitFor();
    const rows = dialog.locator(".approval-inbox-actionable .approval-inbox-row");
    await rows.first().waitFor();
    assert.equal(await rows.count(), 2);
    const approvalRow = rows.filter({ hasText: "Fixture approval for inbox" });
    const otherRow = rows.filter({ hasText: "item/tool/requestUserInput" });
    assert.equal(await approvalRow.count(), 1);
    assert.equal(await otherRow.count(), 1);
    assert.match(await approvalRow.textContent(), /Command/);
    assert.match(await approvalRow.textContent(), /Codex fixture/);
    assert.match(await otherRow.textContent(), /Input/);
    assert.match(await otherRow.textContent(), /Thread/);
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
  const fixture = start("scripts/fixtures/resource-baseline-app-server.mjs", {
    RESOURCE_BASELINE_FIXTURE_PORT: String(fixturePort),
    RESOURCE_BASELINE_CODEX_HOME: temp,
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
  await post("/api/hosts", {
    name: "Unavailable fixture with a deliberately long host label",
    kind: "ws",
    wsUrl: "ws://127.0.0.1:1",
  });
  const storageState = await setup.storageState();

  await verifyInbox(browser, url, storageState, host.id, 1440, fixture);
  await verifyInbox(browser, url, storageState, host.id, 390, fixture);
} finally {
  await browser?.close();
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
