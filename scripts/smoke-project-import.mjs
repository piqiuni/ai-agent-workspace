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
const temp = await mkdtemp(path.join(tempBase, "agent-workspace-project-import-"));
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
  for (let attempt = 0; attempt < 300 && child.exitCode === null; attempt++) {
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

function session(hostId, id, title, cwd, updatedAt) {
  return {
    id,
    hostId,
    title,
    cwd,
    nativeProjectId: cwd === "/work/alpha" ? "native-alpha" : cwd === "/work/beta" ? "native-beta" : null,
    projectId: cwd === "/work/alpha" ? "native-alpha" : cwd === "/work/beta" ? "native-beta" : null,
    source: null,
    updatedAt,
    createdAt: updatedAt - 60_000,
    status: "idle",
    model: "fixture-model",
    reasoningEffort: null,
    preview: null,
    liveOwner: null,
    ownership: "hub-owned",
    provider: "codex",
    nativeId: id,
  };
}

try {
  const hubPort = await freePort();
  const url = `http://127.0.0.1:${hubPort}`;
  const username = "project-import-smoke";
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
  const hostResponse = await setup.request.post(`${url}/api/hosts`, {
    data: { name: "Import fixture host", kind: "ws", wsUrl: "ws://127.0.0.1:9" },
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

  const now = Date.now();
  const sessions = [
    session(hostId, "session-alpha", "Alpha session", "/work/alpha", now),
    session(hostId, "session-beta", "Beta session", "/work/beta", now - 30_000),
    session(hostId, "session-root", "Root session", "/", now - 60_000),
  ];
  const projects = [
    { id: "native-alpha", name: "Alpha native", roots: ["/work/alpha"] },
    { id: "native-beta", name: "Beta native", roots: ["/work/beta"] },
  ];

  const context = await browser.newContext({
    storageState,
    viewport: { width: 1440, height: 900 },
    hasTouch: true,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await page.route("**/api/hosts/*/projects", async (route) => {
    if (route.request().method() !== "GET") {
      await route.fallback();
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ projects }),
    });
  });
  await page.route("**/api/sessions**", async (route) => {
    const requestUrl = new URL(route.request().url());
    if (route.request().method() !== "GET" || requestUrl.pathname !== "/api/sessions") {
      await route.fallback();
      return;
    }
    const query = (requestUrl.searchParams.get("q") ?? "").trim().toLowerCase();
    const visible = query
      ? sessions.filter((entry) => entry.title.toLowerCase().includes(query))
      : sessions;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ sessions: visible, warnings: [], nextCursor: null }),
    });
  });

  await page.goto(url);
  const cta = page.locator('.workbench-start[aria-label="Import projects"]');
  await cta.waitFor();
  assert.equal(await cta.getByRole("button").count(), 1, "the first-run CTA is unique");
  assert.equal(await page.locator(".rail-mode-tabs").count(), 0, "RailModeTabs removed");
  assert.match(await page.locator(".paseo-unmanaged__toggle").innerText(), /Unmanaged directories \(3\)/);
  await snapshot(page, "project-import-cta-1440");

  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    true,
    "390px import CTA does not overflow",
  );
  await snapshot(page, "project-import-cta-390");
  await cta.getByRole("button", { name: "Import projects" }).click();
  const dialog = page.getByRole("dialog", { name: "Import projects" });
  await dialog.waitFor();
  await dialog.locator(".project-import-row").filter({ hasText: "Alpha native" }).waitFor();
  assert.match(await dialog.innerText(), /Alpha native/);
  assert.match(await dialog.innerText(), /Beta native/);
  assert.match(await dialog.innerText(), /filesystem root/i);
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    true,
    "390px import dialog does not overflow",
  );
  await snapshot(page, "project-import-dialog-390");
  await dialog.getByRole("button", { name: "Close project import" }).click();
  await dialog.waitFor({ state: "detached" });

  await page.setViewportSize({ width: 1440, height: 900 });
  const emptyProject = await setup.request.post(`${url}/api/projects`, {
    data: { name: "Empty project" },
  });
  assert.ok(emptyProject.ok(), `empty project: ${emptyProject.status()}`);
  const emptyProjectId = (await emptyProject.json()).project.id;
  const emptyWorkspace = await setup.request.post(`${url}/api/workspaces`, {
    data: { projectId: emptyProjectId, hostId, cwd: "/work/empty" },
  });
  assert.ok(emptyWorkspace.ok(), `empty workspace: ${emptyWorkspace.status()}`);
  await page.reload();
  const rail = page.locator(".rail:not(.rail--drawer)");
  const emptyWorkspaceRow = rail
    .locator('.paseo-workspace[data-managed="true"]')
    .filter({ hasText: "Empty project" });
  await emptyWorkspaceRow.waitFor();
  assert.match(await emptyWorkspaceRow.innerText(), /Empty project/);

  await rail.locator(".paseo-host__add").first().click();
  const importDialog = page.getByRole("dialog", { name: "Import projects" });
  await importDialog.waitFor();
  await importDialog.getByLabel("Import Beta native").click();
  assert.match(await importDialog.innerText(), /Will create 1 Workspace/);
  await importDialog.getByLabel("Project name").fill("Imported alpha");
  await importDialog.getByRole("button", { name: "Import", exact: true }).click();
  await importDialog.waitFor({ state: "detached" });

  const importedAlpha = rail
    .locator('.paseo-workspace[data-managed="true"] .paseo-workspace__main')
    .filter({ hasText: "Imported alpha" });
  await importedAlpha.waitFor();
  assert.equal(
    await rail.locator('.paseo-workspace[data-managed="true"]').filter({ hasText: "Beta native" }).count(),
    0,
    "unimported directories stay outside managed workspaces",
  );
  assert.match(await rail.innerText(), /Imported alpha/);
  assert.match(await rail.innerText(), /Empty project/);
  const unmanagedToggle = rail.locator(".paseo-unmanaged__toggle").first();
  await unmanagedToggle.waitFor();
  assert.match(await unmanagedToggle.innerText(), /Unmanaged directories \(2\)/);
  await snapshot(page, "project-import-rail-1440");

  await importedAlpha.click();
  await page.locator(".workspace-tab").filter({ hasText: "Alpha session" }).waitFor();

  // Expanding unmanaged directories exposes Beta native for direct click or one-click adoption.
  await unmanagedToggle.click();
  await rail
    .locator('.paseo-workspace--unmanaged .paseo-workspace__main')
    .filter({ hasText: "Beta native" })
    .waitFor();

  const searchInput = rail.locator('input[data-rail-search="true"]');
  await searchInput.fill("Beta session");
  await rail.locator('.paseo-search-row[title="Beta session"]').waitFor();
  await searchInput.fill("");

  await rail.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.waitFor();
  await settings.getByRole("tab", { name: "Projects", exact: true }).click();
  await settings.getByRole("heading", { name: "Logical projects" }).waitFor();
  await settings.getByRole("button", { name: "Import projects", exact: true }).click();
  const settingsImport = page.getByRole("dialog", { name: "Import projects" });
  await settingsImport.waitFor();
  await settingsImport.getByRole("button", { name: "Close project import" }).click();
  await settingsImport.waitFor({ state: "detached" });
  await settings.getByRole("button", { name: "Close settings" }).click();

  await page.setViewportSize({ width: 820, height: 900 });
  await page
    .locator(".rail-strip")
    .getByRole("button", { name: "Open session list", exact: true })
    .click();
  const tabletDrawer = page.locator(".rail--drawer");
  await tabletDrawer.waitFor();
  const tabletRowHeights = await tabletDrawer
    .locator(".paseo-workspace__main")
    .evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().height));
  assert.ok(
    tabletRowHeights.length > 0 && tabletRowHeights.every((height) => height >= 44),
    `820px touch workspace rows keep a 44px target: ${JSON.stringify(tabletRowHeights)}`,
  );
  await tabletDrawer.locator(".paseo-host__add").first().click();
  const tabletImport = page.getByRole("dialog", { name: "Import projects" });
  await tabletImport.waitFor();
  await tabletImport.locator(".project-import-row").first().waitFor();
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    true,
    "820px import dialog does not overflow",
  );
  await snapshot(page, "project-import-dialog-820");
  await tabletImport.getByRole("button", { name: "Close project import" }).click();
  await tabletImport.waitFor({ state: "detached" });
  await tabletDrawer.getByRole("button", { name: "Close sessions" }).click();
  await tabletDrawer.waitFor({ state: "detached" });

  await page.setViewportSize({ width: 390, height: 844 });
  await page
    .locator(".workspace-header")
    .getByRole("button", { name: "Collapse sidebar", exact: true })
    .click();
  const drawer = page.locator(".rail--drawer");
  await drawer.waitFor();
  const rowHeights = await drawer
    .locator(".paseo-workspace__main")
    .evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().height));
  assert.ok(rowHeights.length > 0 && rowHeights.every((height) => height >= 44), "touch workspace rows keep a 44px target");
  await drawer.locator(".paseo-host__add").first().click();
  const touchImport = page.getByRole("dialog", { name: "Import projects" });
  await touchImport.waitFor();
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    true,
    "390px drawer import dialog does not overflow",
  );
  await snapshot(page, "project-import-dialog-drawer-390");

  assert.deepEqual(errors, []);
  console.log(
    "Project import smoke passed: CTA, dialog, transaction, zero-session project, rail modes, search fallback, settings entry.",
  );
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
  assert.match(path.basename(target), /^agent-workspace-project-import-/);
  await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
