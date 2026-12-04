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
  assert.equal(await page.locator(".rail-mode-tab--active").innerText(), "Projects");
  assert.match(await page.locator(".rail-empty-note").innerText(), /No imported projects/);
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
  await page.locator(".rail-mode-tab--active").waitFor();
  const emptyGroup = rail.locator(".project-scope-group").filter({ hasText: "Empty project" });
  await emptyGroup.waitFor();
  assert.match(await emptyGroup.innerText(), /Empty project[\s\S]*0/);

  await rail.getByRole("button", { name: "Import projects" }).click();
  const importDialog = page.getByRole("dialog", { name: "Import projects" });
  await importDialog.waitFor();
  await importDialog.getByLabel("Import Beta native").click();
  assert.match(await importDialog.innerText(), /Will create 1 Workspace/);
  await importDialog.getByLabel("Project name").fill("Imported alpha");
  await importDialog.getByRole("button", { name: "Import", exact: true }).click();
  await importDialog.waitFor({ state: "detached" });

  await rail.locator('button.session-row[title="Alpha session"]').waitFor();
  assert.equal(
    await rail.locator('button.session-row[title="Beta session"]').count(),
    0,
    "Projects mode hides sessions outside imported projects",
  );
  assert.match(await rail.innerText(), /Imported alpha/);
  assert.match(await rail.innerText(), /Empty project/);
  const unimported = rail.locator(".rail-mode-count");
  await unimported.waitFor();
  assert.match(await unimported.innerText(), /2/);
  assert.match(await unimported.innerText(), /unimported/);
  await snapshot(page, "project-import-rail-1440");

  await rail.locator('button.session-row[title="Alpha session"]').click();
  await page.locator(".workspace-tab").filter({ hasText: "Alpha session" }).waitFor();
  await rail.getByRole("tab", { name: "Sessions" }).click();
  await rail.locator('button.session-row[title="Beta session"]').waitFor();
  assert.equal(
    await page.locator(".workspace-tab.is-active").filter({ hasText: "Alpha session" }).count(),
    1,
    "changing rail mode preserves the selected Transcript",
  );
  await rail.getByRole("tab", { name: "Projects" }).click();
  assert.equal(
    await page.locator(".workspace-tab.is-active").filter({ hasText: "Alpha session" }).count(),
    1,
    "returning to Projects preserves the selected Transcript",
  );

  const searchInput = rail.locator('input[aria-label="Search sessions"]');
  await searchInput.fill("Beta session");
  await rail.locator(".rail-empty-note").waitFor();
  assert.match(await rail.locator(".rail-empty-note").innerText(), /No matching imported sessions/);
  await rail.getByRole("button", { name: "Search all sessions" }).click();
  await rail.locator('button.session-row[title="Beta session"]').waitFor();
  assert.equal(await page.locator(".rail-mode-tab--active").innerText(), "Sessions");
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
  const tabletModeHeights = await tabletDrawer
    .locator(".rail-mode-tab")
    .evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().height));
  assert.ok(
    tabletModeHeights.every((height) => height >= 44),
    `820px touch rail modes keep a 44px target: ${JSON.stringify(tabletModeHeights)}`,
  );
  await tabletDrawer.getByRole("button", { name: "Import projects" }).click();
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
  const modeHeights = await drawer
    .locator(".rail-mode-tab")
    .evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().height));
  assert.ok(modeHeights.every((height) => height >= 44), "touch rail modes keep a 44px target");
  await drawer.getByRole("button", { name: "Import projects" }).click();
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
