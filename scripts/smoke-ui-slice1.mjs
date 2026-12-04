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

const snapshotDir = process.env.SMOKE_SNAPSHOT_DIR;
const tempBase = await realpath(tmpdir());
const temp = await mkdtemp(path.join(tempBase, "agent-workspace-ui-slice1-"));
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

function channel(value) {
  return Number.parseFloat(value) / 255;
}

function luminance(rgb) {
  const [r, g, b] = rgb.map((value) =>
    value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(background, foreground) {
  const first = luminance(background);
  const second = luminance(foreground);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

function rgb(value) {
  const match = value.match(/rgba?\((\d+)[,\s]+(\d+)[,\s]+(\d+)/);
  assert.ok(match, `unexpected color: ${value}`);
  return [channel(match[1]), channel(match[2]), channel(match[3])];
}

async function disabledPrimary(page, name) {
  const button = page.getByRole("button", { name, exact: true });
  await button.waitFor();
  assert.equal(await button.isDisabled(), true);
  const style = await button.evaluate((element) => {
    const computed = getComputedStyle(element);
    return { background: computed.backgroundColor, color: computed.color };
  });
  const ratio = contrast(rgb(style.background), rgb(style.color));
  assert.ok(ratio >= 4.5, `${name} disabled contrast ${ratio.toFixed(2)}`);
  return ratio;
}

async function focused(page, locator) {
  return locator.evaluate((element) => document.activeElement === element);
}

try {
  const hubPort = await freePort();
  const url = `http://127.0.0.1:${hubPort}`;
  const username = "ui-slice1-smoke";
  const password = randomBytes(24).toString("hex");
  const hub = start("server/dist/index.js", {
    HOST: "127.0.0.1",
    PORT: String(hubPort),
    CODEX_HUB_DATA: temp,
    CODEX_HUB_SECRET: randomBytes(32).toString("hex"),
    CODEX_HUB_ALLOW_INITIAL_SETUP: "1",
  });
  await ready(`${url}/api/health`, hub);
  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || "msedge" });

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addInitScript(() => {
    localStorage.setItem("codex.prefs.locale", "en-US");
  });
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(url);

  const setup = page.locator(".login-card");
  await setup.waitFor();
  assert.match(await setup.locator(".login-mark").innerText(), /Set up AI Agent Workspace/);
  assert.equal(await setup.locator(".button--accent").count(), 1);
  const setupContrast = await disabledPrimary(page, "Create administrator");
  await snapshot(page, "setup-1440");

  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await snapshot(page, "setup-390");

  const setupResponse = await context.request.post(`${url}/api/auth/setup`, {
    data: { username, password },
  });
  assert.ok(setupResponse.ok(), `setup: ${setupResponse.status()}`);
  await context.clearCookies();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.reload();
  const login = page.locator(".login-card");
  await login.waitFor();
  assert.equal(await login.locator(".login-mark").innerText(), "AI Agent Workspace");
  assert.equal(await login.locator(".button--accent").count(), 1);
  const loginContrast = await disabledPrimary(page, "Sign in");
  await snapshot(page, "login-1440");

  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await snapshot(page, "login-390");

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByLabel("Username", { exact: true }).fill(username);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.locator(".workbench-empty .workbench-start").waitFor();
  await snapshot(page, "console-1440");

  const settingsTrigger = page.getByRole("button", { name: "Settings", exact: true });
  await settingsTrigger.click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.waitFor();
  assert.equal(await settings.locator(".button--accent").count(), 0);
  await snapshot(page, "settings-1440");
  await page.setViewportSize({ width: 390, height: 844 });
  await snapshot(page, "settings-390");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.keyboard.press("Escape");
  await settings.waitFor({ state: "detached" });
  assert.equal(await focused(page, settingsTrigger), true);

  const inboxTrigger = page.getByRole("button", { name: "Approval inbox", exact: true });
  await inboxTrigger.click();
  const inbox = page.getByRole("dialog", { name: "Approval inbox" });
  await inbox.waitFor();
  await page.keyboard.press("Escape");
  await inbox.waitFor({ state: "detached" });
  assert.equal(await focused(page, inboxTrigger), true);

  const newSessionTrigger = page
    .locator(".rail:not(.rail--drawer)")
    .getByRole("button", { name: "New session", exact: true });
  await newSessionTrigger.click();
  const newSession = page.getByRole("dialog", { name: "New session" });
  await newSession.waitFor();
  await snapshot(page, "new-session-1440");
  await page.setViewportSize({ width: 390, height: 844 });
  await snapshot(page, "new-session-390");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.keyboard.press("Escape");
  await newSession.waitFor({ state: "detached" });
  assert.equal(await focused(page, newSessionTrigger), true);

  await page.setViewportSize({ width: 390, height: 844 });
  await snapshot(page, "console-390");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.deepEqual(errors, []);
  console.log(
    `UI slice 1 passed. Disabled contrast: setup ${setupContrast.toFixed(2)}, login ${loginContrast.toFixed(2)}.`,
  );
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
  assert.match(path.basename(target), /^agent-workspace-ui-slice1-/);
  await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
