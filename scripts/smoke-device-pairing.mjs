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
const temp = await mkdtemp(path.join(tempBase, "agent-workspace-device-pairing-"));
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

async function ready(url, child) {
  for (let attempt = 0; attempt < 80 && child.exitCode === null; attempt++) {
    const response = await fetch(url, { signal: AbortSignal.timeout(1_000) }).catch(() => null);
    if (response?.ok) return;
    await delay(100);
  }
  throw new Error(`Fixture did not start: ${url}`);
}

async function openSettings(page, mobile = false) {
  if (mobile) {
    await page.getByRole("button", { name: "Open session list" }).click();
    await page.locator(".drawer-layer").waitFor();
  }
  await page.getByRole("button", { name: "Settings" }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.waitFor();
  await settings.getByRole("heading", { name: "Device pairing" }).waitFor();
  return settings;
}

async function pairingState(settings) {
  return settings.locator(".device-pairing-row .device-pairing-value").first().innerText();
}

async function assertNoHorizontalOverflow(page) {
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    true,
  );
}

async function verifyDesktop(browser, url, storageState) {
  const context = await browser.newContext({
    storageState,
    viewport: { width: 1440, height: 900 },
  });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(12_000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(url);

    const settings = await openSettings(page);
    assert.equal(await pairingState(settings), "blocked");
    assert.match(
      await settings.locator(".device-pairing-note").innerText(),
      /not a login/,
    );
    assert.match(await settings.locator(".device-pairing-note").innerText(), /Host access/);

    const [created] = await Promise.all([
      page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === "/api/auth/device-pairing" &&
          response.request().method() === "POST",
      ),
      settings.getByRole("button", { name: "Create pairing intent" }).click(),
    ]);
    assert.equal(created.status(), 201);

    assert.equal(await pairingState(settings), "pending_confirmation");
    const code = await settings.locator(".device-pairing-code code").innerText();
    assert.ok(code.length >= 20, `pairing code is too short: ${code}`);
    assert.match(await settings.locator(".device-pairing-expiry").innerText(), /^expires in /);

    const [conflict] = await Promise.all([
      page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === "/api/auth/device-pairing" &&
          response.request().method() === "POST",
      ),
      settings.getByRole("button", { name: "Create pairing intent" }).click(),
    ]);
    assert.equal(conflict.status(), 409);
    const conflictError = settings.locator(".field-error");
    await conflictError.waitFor();
    assert.match(await conflictError.innerText(), /already pending/);

    await context.clearCookies();
    const [anonymous] = await Promise.all([
      page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === "/api/auth/device-pairing" &&
          response.request().method() === "POST",
      ),
      settings.getByRole("button", { name: "Create pairing intent" }).click(),
    ]);
    assert.equal(anonymous.status(), 401);
    await conflictError.waitFor();
    assert.match(await conflictError.innerText(), /Not signed in/);

    await assertNoHorizontalOverflow(page);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}

async function verifyNarrow(browser, url, storageState) {
  const context = await browser.newContext({
    storageState,
    viewport: { width: 390, height: 844 },
  });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(12_000);
    await page.goto(url);
    const settings = await openSettings(page, true);

    assert.equal(await pairingState(settings), "pending_confirmation");
    for (const selector of [
      ".device-pairing-code code",
      ".device-pairing-expiry",
      ".device-pairing-note",
    ]) {
      const box = await settings.locator(selector).boundingBox();
      assert.ok(box, `${selector} has no layout box`);
      assert.ok(
        box.x >= 0 && box.x + box.width <= 390,
        `${selector} overflows the viewport`,
      );
    }
    await assertNoHorizontalOverflow(page);
  } finally {
    await context.close();
  }
}

try {
  const hubPort = await freePort();
  const url = `http://127.0.0.1:${hubPort}`;
  const username = "device-pairing-smoke";
  const password = randomBytes(24).toString("hex");
  const hub = spawn(process.execPath, ["server/dist/index.js"], {
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(hubPort),
      CODEX_HUB_DATA: temp,
      CODEX_HUB_ADMIN_USER: username,
      CODEX_HUB_ADMIN_PASSWORD: password,
      CODEX_HUB_SECRET: randomBytes(32).toString("hex"),
    },
    stdio: ["ignore", "inherit", "inherit"],
    windowsHide: true,
  });
  children.push(hub);
  await ready(`${url}/api/health`, hub);

  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || "msedge" });
  const setup = await browser.newContext();
  const login = await setup.request.post(`${url}/api/auth/login`, {
    data: { username, password },
  });
  assert.ok(login.ok(), `login: ${login.status()}`);
  const storageState = await setup.storageState();

  await verifyDesktop(browser, url, storageState);
  await verifyNarrow(browser, url, storageState);
  await setup.close();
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
  assert.match(path.basename(target), /^agent-workspace-device-pairing-/);
  await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
