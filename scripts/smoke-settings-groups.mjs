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

const GROUPS = [
  { id: "hosts", label: "Hosts & CLIs", heading: "Hosts" },
  { id: "projects", label: "Projects", heading: "Logical projects" },
  { id: "mcp-skills", label: "MCP & Skills", heading: "MCP & Skills" },
  { id: "general", label: "Appearance", heading: "Preferences" },
  { id: "account", label: "Account & Sign-in", heading: "Account profile" },
  { id: "diagnostics", label: "Diagnostics", heading: "Diagnostics" },
  { id: "security", label: "Security", heading: "Device pairing" },
];

const tempBase = await realpath(tmpdir());
const temp = await mkdtemp(path.join(tempBase, "agent-workspace-settings-groups-"));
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
  const viewportWidth = page.viewportSize()?.width ?? 1440;
  if (viewportWidth < 768) {
    await page.locator('[data-mobile-tab="more"]:visible').first().click();
    await page.locator('[data-mobile-more-item="settings"]:visible').first().click();
  } else {
    await page.locator('button[title="Settings"]:visible').first().click();
  }
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.waitFor();
  return settings;
}

async function snapshot(page, dir, name) {
  await mkdir(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, `${name}.png`) });
}

async function verifyWidth(browser, url, storageState, width, dir) {
  const context = await browser.newContext({
    storageState,
    viewport: { width, height: width === 390 ? 844 : 900 },
  });
  try {
    const page = await context.newPage();
    await context.addInitScript(() => {
      localStorage.setItem("codex.prefs.locale", "en-US");
    });
    page.setDefaultTimeout(15_000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(url);
    const settings = await openSettings(page);

    for (const group of GROUPS) {
      const tab = settings.getByRole("tab", { name: group.label, exact: true });
      await tab.click();
      assert.equal(await tab.getAttribute("aria-selected"), "true");
      await settings.getByRole("heading", { name: group.heading }).waitFor();
      assert.equal(
        await settings.locator(".settings-panel").getAttribute("aria-label"),
        group.label,
      );
      const drawer = await settings.evaluate((element) => ({
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
      }));
      assert.ok(
        drawer.scrollWidth <= drawer.clientWidth + 1,
        `${group.id} drawer overflows at ${width}px: ${JSON.stringify(drawer)}`,
      );
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true,
        `${group.id} page overflows at ${width}px`,
      );
      await snapshot(page, dir, `settings-${group.id}-${width}`);
    }

    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}

try {
  const hubPort = await freePort();
  const url = `http://127.0.0.1:${hubPort}`;
  const username = "settings-groups-smoke";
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
    path.join(process.cwd(), "smoke-artifacts", "settings-groups");

  await verifyWidth(browser, url, storageState, 1440, dir);
  await verifyWidth(browser, url, storageState, 390, dir);
  await setup.close();
  console.log(`settings group screenshots written to ${dir}`);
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
  assert.match(path.basename(target), /^agent-workspace-settings-groups-/);
  await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
