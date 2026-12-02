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
const temp = await mkdtemp(path.join(tempBase, "agent-workspace-i18n-"));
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

async function openSettings(page) {
  const clicked = await page.evaluate(() => {
    const nodes = [
      ...document.querySelectorAll(
        '.rail-hostbar [title="设置"], .workspace-header [title="设置"]',
      ),
    ];
    const node = nodes.find((entry) => entry.getClientRects().length > 0);
    node?.click();
    return Boolean(node);
  });
  assert.equal(clicked, true, "could not find a visible Settings trigger");
  const dialog = page.locator(".settings-drawer");
  await dialog.waitFor();
  return dialog;
}

async function openSettingsEnglish(page) {
  const clicked = await page.evaluate(() => {
    const nodes = [
      ...document.querySelectorAll(
        '.rail-hostbar [title="Settings"], .workspace-header [title="Settings"]',
      ),
    ];
    const node = nodes.find((entry) => entry.getClientRects().length > 0);
    node?.click();
    return Boolean(node);
  });
  assert.equal(clicked, true, "could not find a visible Settings trigger");
  const dialog = page.locator(".settings-drawer");
  await dialog.waitFor();
  return dialog;
}

async function openNewSession(page, name) {
  await page.locator(`.workspace-tabs [title="${name}"]`).first().click();
  await page.locator(".new-session-dialog").waitFor();
}

async function assertNoMissingKeys(page, label) {
  const markers = await page.locator("body").evaluate((body) => {
    const text = body.textContent ?? "";
    return text.match(/⟦[^⟧]+⟧/g) ?? [];
  });
  assert.deepEqual(markers, [], `${label}: missing i18n keys ${markers.join(", ")}`);
}

async function assertNoOverflow(page, label) {
  const overflow = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth > innerWidth + 1,
    width: innerWidth,
    scrollWidth: document.documentElement.scrollWidth,
  }));
  assert.equal(overflow.page, false, `${label}: horizontal overflow ${JSON.stringify(overflow)}`);
}

async function switchToEnglish(page) {
  const settings = await openSettings(page);
  await settings.getByRole("tab", { name: "外观", exact: true }).click();
  const zhButton = settings.getByRole("button", { name: "中文", exact: true });
  const enButton = settings.getByRole("button", { name: "English", exact: true });
  assert.equal(await zhButton.getAttribute("aria-pressed"), "true");
  assert.equal(await enButton.getAttribute("aria-pressed"), "false");
  await enButton.click();
  await page.waitForFunction(() => document.documentElement.lang === "en-US");
  assert.equal(await settings.getAttribute("aria-label"), "Settings");
  assert.equal(
    await page.evaluate(() => localStorage.getItem("codex.prefs.locale")),
    "en-US",
  );
  await assertNoMissingKeys(page, "settings after switching to English");
  await page.reload();
  await page.locator(".workspace-header").waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.lang), "en-US");
  assert.equal(
    await page.evaluate(() => localStorage.getItem("codex.prefs.locale")),
    "en-US",
  );
}

async function verifyWidth(browser, url, storageState, width, dir) {
  const context = await browser.newContext({
    storageState,
    viewport: { width, height: width === 390 ? 844 : 900 },
  });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(20_000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(url);
    await page.locator(".workspace-header").waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.lang), "zh-CN");
    await assertNoMissingKeys(page, `zh workbench ${width}`);
    await assertNoOverflow(page, `zh workbench ${width}`);

    const settings = await openSettings(page);
    await settings.getByRole("tab", { name: "外观", exact: true }).click();
    await settings.getByRole("heading", { name: "偏好设置" }).waitFor();
    await assertNoMissingKeys(page, `zh settings ${width}`);
    await assertNoOverflow(page, `zh settings ${width}`);
    await mkdir(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `settings-zh-${width}.png`) });
    await settings.locator(".settings-head [title=\"关闭设置\"]").click();

    await openNewSession(page, "新建会话");
    assert.equal(await page.locator("#new-session-title").textContent(), "新建会话");
    await assertNoMissingKeys(page, `zh new-session dialog ${width}`);
    await assertNoOverflow(page, `zh new-session dialog ${width}`);
    await page.screenshot({ path: path.join(dir, `new-session-zh-${width}.png`) });
    await page.locator(".new-session-dialog .dialog-foot button").first().click();

    await switchToEnglish(page);
    await assertNoOverflow(page, `en workbench ${width}`);

    const englishSettings = await openSettingsEnglish(page);
    await englishSettings.getByRole("tab", { name: "Appearance", exact: true }).click();
    await englishSettings.getByRole("heading", { name: "Preferences" }).waitFor();
    await assertNoMissingKeys(page, `en settings ${width}`);
    await assertNoOverflow(page, `en settings ${width}`);
    await page.screenshot({ path: path.join(dir, `settings-en-${width}.png`) });
    await englishSettings.locator(".settings-head [title=\"Close settings\"]").click();

    await openNewSession(page, "New session");
    assert.equal(await page.locator("#new-session-title").textContent(), "New session");
    await assertNoMissingKeys(page, `en new-session dialog ${width}`);
    await assertNoOverflow(page, `en new-session dialog ${width}`);
    await page.screenshot({ path: path.join(dir, `new-session-en-${width}.png`) });

    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}

try {
  const hubPort = await freePort();
  const url = `http://127.0.0.1:${hubPort}`;
  const username = "i18n-smoke";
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
  const dir =
    process.env.SMOKE_SNAPSHOT_DIR ||
    path.join(process.cwd(), "smoke-artifacts", "i18n");

  await verifyWidth(browser, url, storageState, 1440, dir);
  await verifyWidth(browser, url, storageState, 390, dir);
  await setup.close();
  console.log(`i18n smoke screenshots written to ${dir}`);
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
  assert.match(path.basename(target), /^agent-workspace-i18n-/);
  await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
