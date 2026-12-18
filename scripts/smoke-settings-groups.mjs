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
  { id: "hosts", label: "Hosts & CLIs" },
  { id: "provider-accounts", label: "Provider Accounts" },
  { id: "projects", label: "Projects" },
  { id: "git-worktrees", label: "Git & Worktrees" },
  { id: "storage", label: "Device Storage" },
  { id: "mcp-skills", label: "MCP & Skills" },
  { id: "general", label: "Appearance" },
  { id: "shortcuts", label: "Shortcuts" },
  { id: "quick-window", label: "Quick Window" },
  { id: "account", label: "Account & Sign-in" },
  { id: "diagnostics", label: "Diagnostics" },
  { id: "devices", label: "Devices & Pairing" },
  { id: "security", label: "Security" },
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
  await page.locator(".settings-panel .spinner:visible").first().waitFor({ state: "hidden" });
  await mkdir(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, `${name}.png`) });
}

async function verifyDensity(page, settings, group, dir, suffix) {
  if (group === "projects") {
    const path = settings.locator(".project-path").first();
    const summary = path.locator("summary");
    const code = path.locator("code");
    const collapsed = await code.evaluate((el) => el.clientHeight);
    await summary.press("Enter");
    assert.ok(await path.evaluate((el) => el.open));
    assert.ok(await code.evaluate((el) => el.clientHeight > 0 && el.scrollWidth <= el.clientWidth + 1));
    assert.ok(await code.evaluate((el) => el.clientHeight) > collapsed);
    await snapshot(page, dir, `settings-path-expanded-${suffix}`);
    await summary.press("Space");
    assert.equal(await path.evaluate((el) => el.open), false);
  }
  if (group === "general") {
    const grid = settings.locator(".skin-grid");
    const cards = grid.locator("[data-skin-option]");
    const selected = grid.locator('[aria-checked="true"]');
    const original = await selected.getAttribute("data-skin-option");
    const other = grid.locator('[aria-checked="false"]').first();
    const next = await other.getAttribute("data-skin-option");
    const before = await grid.boundingBox();
    await other.click();
    assert.equal(await selected.getAttribute("data-skin-option"), next);
    const after = await grid.boundingBox();
    assert.equal(before.height, after.height);
    assert.ok(await cards.evaluateAll((nodes) => nodes.every((el) =>
      el.clientHeight >= 44 && el.clientHeight <= 90 && el.scrollWidth <= el.clientWidth + 1)));
    await grid.scrollIntoViewIfNeeded();
    await snapshot(page, dir, `settings-palette-${suffix}`);
    await grid.locator(`[data-skin-option="${original}"]`).click();
  }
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
    await page.route("**/api/provider-accounts", (route) => route.fulfill({
      json: {
        agy: { available: false, currentAccountId: null, activeDrift: false, authEmail: null, accounts: [] },
        codex: { currentPresent: false, activeAccountId: null, accounts: [] },
        autoSwitch: {
          config: {
            enabled: false, thresholdPercent: 15, watchGroups: ["gemini", "claude-gpt"],
            normalIntervalSec: 300, lowIntervalSec: 60, criticalIntervalSec: 15,
            restartOnlyRunning: true, webhookConfigured: false, updatedAt: 0,
          },
          status: {
            running: false, currentTier: "stopped", nextIntervalSec: 0,
            lastCheckAt: null, lastSwitchAt: null, lastError: null, logs: [],
          },
        },
      },
    }));
    await page.goto(url);
    const settings = await openSettings(page);
    const workspaces = ["north", "south", "west", "east"].map((folder) => ({
      hostId: "fixture",
      id: `workspace-${folder}`,
      projectId: "print",
      branch: "main",
      kind: "checkout",
      parentWorkspaceId: null,
      cwd: `C:/Projects/${"archive-".repeat(9)}/${folder}/models/3DPrint`,
    }));
    await page.route("**/api/projects", (route) => route.fulfill({
      json: { projects: [{ id: "print", name: "3DPrint", roots: [], workspaces }] },
    }));
    await page.route("**/api/workspaces", (route) => route.fulfill({
      json: { workspaces: [...workspaces, workspaces[0]] },
    }));
    assert.equal(await settings.locator(".settings-group").count(), GROUPS.length);
    const search = settings.locator(".settings-page-search input");
    await search.fill("typography");
    const results = settings.getByRole("listbox");
    const bounds = await results.boundingBox();
    assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width + 1);
    await search.press("Escape");
    await results.waitFor({ state: "hidden" });
    await search.fill("typography");
    await search.press("Enter");
    await settings.locator("#settings-ui-font-size").waitFor();
    await settings.locator("#settings-group-general").press("ArrowDown");
    await settings.locator('#settings-group-shortcuts[aria-selected="true"]').waitFor();

    for (const group of GROUPS) {
      const tab = settings.getByRole("tab", { name: group.label, exact: true });
      await tab.click();
      await settings.locator(`#settings-group-${group.id}[aria-selected="true"]`).waitFor({ state: "attached" }).catch(async (error) => {
        await page.screenshot({ path: path.join(dir, `failed-${group.id}-${width}.png`) });
        throw new Error(`${group.id} at ${width}: ${errors.join(", ")}`, { cause: error });
      });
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
      if (group.id === "projects") {
        const names = settings.locator(".project-workspace-row__name");
        await names.nth(3).waitFor();
        assert.equal(await names.count(), 4);
        assert.equal(new Set(await names.allTextContents()).size, 4);
        const rows = settings.locator(".project-workspace-row");
        const clipped = await rows.evaluateAll((nodes) => nodes.filter(
          (row) => row.scrollWidth > row.clientWidth + 1,
        ).length);
        assert.equal(clipped, 0, `project rows clipped at ${width}px`);
      }
      await snapshot(page, dir, `settings-${group.id}-${width}`);
      await verifyDensity(page, settings, group.id, dir, width);
      const overflow = await settings.locator(".settings-page-scroll").evaluate((element) =>
        element.scrollWidth - element.clientWidth,
      );
      assert.ok(overflow <= 1, `${group.id} content overflows by ${overflow}px at ${width}px`);
    }

    await settings.locator("#settings-group-general").click();
    await settings.locator('[data-settings-section="preferences"]').getByRole("button", { name: "Dark", exact: true }).click();
    await settings.getByRole("button", { name: "中文", exact: true }).click();
    const localized = page.locator('[data-settings-layout="fullpage"]');
    await localized.locator('[data-font-preset-px]').last().click();
    for (const group of GROUPS) {
      const tab = localized.locator(`#settings-group-${group.id}`);
      await tab.click();
      await localized.locator(`#settings-group-${group.id}[aria-selected="true"]`).waitFor({ state: "attached" });
      if (group.id === "projects") await localized.locator(".project-workspace-row").nth(3).waitFor();
      await snapshot(page, dir, `settings-${group.id}-${width}-zh-dark-large`);
      await verifyDensity(page, localized, group.id, dir, `${width}-zh-dark-large`);
      const overflow = await localized.locator(".settings-page-scroll").evaluate((element) =>
        element.scrollWidth - element.clientWidth,
      );
      assert.ok(overflow <= 1, `${group.id} zh-dark-large overflows by ${overflow}px at ${width}px`);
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
  await verifyWidth(browser, url, storageState, 820, dir);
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
