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
const temp = await mkdtemp(path.join(tempBase, "agent-workspace-tabs-smoke-"));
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

function session(hostId, id, title, updatedAt, cwd = "/work/alpha") {
  return {
    id,
    hostId,
    title,
    cwd,
    nativeProjectId: null,
    projectId: null,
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

async function openMenuTab(page, title) {
  const trigger = page.locator(".workspace-tabs__trigger");
  await trigger.click();
  await page
    .locator(".workspace-tab-menu__main")
    .filter({ hasText: title })
    .click();
  await page.locator(".workspace-tab-menu").waitFor({ state: "detached" });
}

try {
  const hubPort = await freePort();
  const url = `http://127.0.0.1:${hubPort}`;
  const username = "workspace-tabs-smoke";
  const password = randomBytes(24).toString("hex");
  const hub = start("server/dist/index.js", {
    HOST: "127.0.0.1",
    PORT: String(hubPort),
    CODEX_HUB_DATA: temp,
    CODEX_HUB_ADMIN_USER: username,
    CODEX_HUB_ADMIN_PASSWORD: password,
    CODEX_HUB_SECRET: randomBytes(32).toString("hex"),
  });
  await ready(`${url}/api/health`, hub);

  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || "msedge" });
  const setup = await browser.newContext();
  const login = await setup.request.post(`${url}/api/auth/login`, {
    data: { username, password },
  });
  assert.ok(login.ok(), `login: ${login.status()}`);
  const me = await setup.request.get(`${url}/api/me`);
  assert.ok(me.ok(), `me: ${me.status()}`);
  const userId = (await me.json()).user.id;
  const hostResponse = await setup.request.post(`${url}/api/hosts`, {
    data: { name: "Tabs fixture", kind: "ws", wsUrl: "ws://127.0.0.1:9" },
  });
  assert.ok(hostResponse.ok(), `host: ${hostResponse.status()}`);
  const hostId = (await hostResponse.json()).host.id;
  const alphaImport = await setup.request.post(`${url}/api/projects/import`, {
    data: { name: "Alpha workspace", workspaces: [{ hostId, cwd: "/work/alpha" }] },
  });
  assert.ok(alphaImport.ok(), `import alpha: ${alphaImport.status()}`);
  const gammaImport = await setup.request.post(`${url}/api/projects/import`, {
    data: { name: "Gamma workspace", workspaces: [{ hostId, cwd: "/work/gamma" }] },
  });
  assert.ok(gammaImport.ok(), `import gamma: ${gammaImport.status()}`);
  const storageState = await setup.storageState();
  storageState.origins = [
    ...storageState.origins.filter((entry) => entry.origin !== url),
    {
      origin: url,
      localStorage: [{ name: "codex.prefs.locale", value: "en-US" }],
    },
  ];

  let archived = false;
  const now = Date.now();
  const sessions = [
    session(hostId, "session-a", "Alpha session", now, "/work/alpha"),
    session(hostId, "session-b", "Beta session", now - 30_000, "/work/alpha"),
    session(hostId, "session-c", "Gamma session", now - 60_000, "/work/gamma"),
  ];
  const service = {
    id: "svc-tabs",
    hostId,
    port: 4173,
    label: "Docs preview",
    url: `/svc/svc-tabs/`,
    publicUrl: null,
    createdAt: now,
    lastUsedAt: null,
  };

  const context = await browser.newContext({
    storageState,
    viewport: { width: 1440, height: 900 },
  });
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));

  const openStreams = new Map();
  page.on("request", (request) => {
    const pathname = new URL(request.url()).pathname;
    if (!/\/sessions\/[^/]+\/stream$/.test(pathname)) return;
    openStreams.set(request, pathname.split("/")[5] ?? "unknown");
  });
  const closeStream = (request) => {
    openStreams.delete(request);
  };
  page.on("requestfinished", closeStream);
  page.on("requestfailed", closeStream);

  let terminalStops = 0;
  await page.route("**/api/sessions*", async (route) => {
    const requestUrl = new URL(route.request().url());
    if (route.request().method() !== "GET" || requestUrl.pathname !== "/api/sessions") {
      await route.fallback();
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        sessions: sessions.map((entry) =>
          entry.id === "session-b" && archived ? { ...entry, archived: true } : entry,
        ),
        warnings: [],
      }),
    });
  });
  await page.route("**/api/hosts/*/services", async (route) => {
    if (route.request().method() !== "GET") {
      await route.fallback();
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ services: [service] }),
    });
  });
  await page.route("**/api/hosts/*/sessions/*/terminal", async (route) => {
    if (route.request().method() === "DELETE") {
      terminalStops += 1;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true }),
      });
      return;
    }
    if (route.request().method() === "POST") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ terminalId: "terminal-fixture", cwd: "/work/alpha", running: true }),
      });
      return;
    }
    await route.fallback();
  });
  await page.route("**/api/hosts/*/sessions/*/stream", async (route) => {
    // Keep the SSE response pending so tab switching has a real connection to
    // cancel. The request lifecycle is what this smoke asserts, not payloads.
    await delay(15_000);
    await route.fulfill({
      status: 200,
      headers: { "content-type": "text/event-stream" },
      body: "",
    });
  });

  await page.goto(url);
  const rail = page.locator(".rail:not(.rail--drawer)");
  await page.locator(".workbench-empty").waitFor();
  assert.equal(await rail.locator(".rail-mode-tabs").count(), 0, "RailModeTabs removed");
  assert.equal(await page.locator(".workspace-header").evaluate((el) => el.getBoundingClientRect().height), 40);
  assert.equal(await page.locator(".workspace-tabs").evaluate((el) => el.getBoundingClientRect().height), 36);
  await snapshot(page, "guide-1440");
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    true,
    "390px setup guide does not overflow horizontally",
  );
  await snapshot(page, "guide-390");
  await page.setViewportSize({ width: 1440, height: 900 });

  const alphaWorkspace = rail
    .locator('.paseo-workspace[data-managed="true"] .paseo-workspace__main')
    .filter({ hasText: "Alpha workspace" });
  const gammaWorkspace = rail
    .locator('.paseo-workspace[data-managed="true"] .paseo-workspace__main')
    .filter({ hasText: "Gamma workspace" });

  if (process.env.SMOKE_WORKTREE_ONLY !== "1") {
  // First entry into Alpha workspace automatically opens its newest session.
  await alphaWorkspace.click();
  await page.locator(".workspace-tab").filter({ hasText: "Alpha session" }).waitFor();
  await delay(400);
  assert.deepEqual([...openStreams.values()], ["session-a"], "one stream for the active agent tab");

  // Open Beta session from the right-hand Workspace History dropdown.
  await page.locator('[data-workspace-history-trigger="true"]').click();
  const historyPopover = page.locator("#workspace-history-popover");
  await historyPopover.waitFor();
  await historyPopover
    .locator('.workspace-history__row[data-history-session-id="session-b"] .workspace-history__main')
    .click();
  await page.locator(".workspace-tab").filter({ hasText: "Beta session" }).waitFor();
  await delay(400);
  assert.deepEqual([...openStreams.values()], ["session-b"], "switching aborts the previous stream");

  await page.getByRole("button", { name: "Open terminal", exact: true }).click();
  await page.locator('.workspace-tab[data-tab-kind="terminal"]').waitFor();
  assert.equal(await page.locator(".workspace-tab").count(), 3, "two sessions plus one terminal tab");
  for (let attempt = 0; attempt < 30 && [...openStreams.values()].includes("session-b"); attempt++) {
    await delay(100);
  }
  assert.equal([...openStreams.values()].includes("session-b"), false, "terminal tab owns no transcript stream");

  await page.getByRole("button", { name: "Show Preview", exact: true }).click();
  const serviceRow = page.locator(".service-panel__main").filter({ hasText: "Docs preview" });
  await serviceRow.click();
  await page.locator(".service-tab-view").waitFor();
  assert.equal(await page.locator(".workspace-tab").count(), 4);
  await snapshot(page, "service-tab-1440");
  await page.locator('.workspace-tab[data-tab-kind="service"].is-active .workspace-tab__close').click();
  await page.locator(".service-tab-view").waitFor({ state: "detached" });
  assert.equal(await page.locator(".workspace-tab").count(), 3, "service tab closes without a session");

  // Verify v2 workspace tab isolation: switching to Gamma shows only Gamma's tabs,
  // and returning to Alpha restores all 3 Alpha tabs.
  await gammaWorkspace.click();
  await page.locator(".workspace-tab").filter({ hasText: "Gamma session" }).waitFor();
  assert.equal(await page.locator(".workspace-tab").count(), 1, "Gamma workspace shows only Gamma tabs");
  await alphaWorkspace.click();
  await page.locator(".workspace-tab").filter({ hasText: "Alpha session" }).waitFor();
  assert.equal(await page.locator(".workspace-tab").count(), 3, "returning to Alpha restores its 3 tabs");

  await page.locator(".workspace-tab__main").filter({ hasText: "Alpha session" }).click();
  await delay(400);
  assert.deepEqual([...openStreams.values()], ["session-a"], "only the selected agent tab streams");
  await snapshot(page, "tabs-1440");
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    true,
    "1440px tabs do not overflow the page",
  );

  await delay(350);
  await page.reload();
  await page.locator(".workspace-tab").filter({ hasText: "Alpha session" }).waitFor();
  assert.equal(await page.locator(".workspace-tab").count(), 3, "reload restores every open tab");
  assert.equal(
    await page.locator(".workspace-tab.is-active").filter({ hasText: "Alpha session" }).count(),
    1,
    "reload restores the active tab",
  );

  await page
    .locator('.workspace-tab[data-tab-kind="agent"] .workspace-tab__main')
    .filter({ hasText: "Beta session" })
    .click();
  await delay(350);
  archived = true;
  await page.reload();
  await page.locator(".workspace-tab").filter({ hasText: "Alpha session" }).waitFor();
  assert.equal(
    await page
      .locator('.workspace-tab[data-tab-kind="agent"].is-dormant')
      .filter({ hasText: "Beta session" })
      .count(),
    1,
    "archived tab stays visible as dormant",
  );
  assert.equal(
    await page.locator(".workspace-tab.is-active").filter({ hasText: "Alpha session" }).count(),
    1,
    "active falls back to the most recent live tab",
  );
  await delay(400);
  assert.deepEqual([...openStreams.values()], ["session-a"], "dormant tab opens no stream");

  await page.getByRole("button", { name: "Collapse sidebar", exact: true }).click();
  assert.equal(await page.locator(".rail:not(.rail--drawer)").evaluate((el) => el.getClientRects().length), 0);
  await page.getByRole("button", { name: "Expand sidebar", exact: true }).click();

  await page.locator('.workspace-tab[data-tab-kind="terminal"] .workspace-tab__main').click();
  await page.locator('.workspace-tab[data-tab-kind="terminal"] .workspace-tab__close').click();
  await delay(250);
  assert.equal(terminalStops, 1, "closing a terminal tab stops its process first");
  assert.equal(await page.locator('.workspace-tab[data-tab-kind="terminal"]').count(), 0);

  await page.setViewportSize({ width: 390, height: 844 });
  const trigger = page.locator(".workspace-tabs__trigger");
  await trigger.waitFor();
  await trigger.click();
  const menu = page.locator(".workspace-tab-menu");
  await menu.waitFor();
  const rowHeights = await page
    .locator(".workspace-tab-menu__main")
    .evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().height));
  assert.ok(rowHeights.length >= 2 && rowHeights.every((height) => height >= 44));
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "detached" });
  assert.equal(await trigger.evaluate((element) => document.activeElement === element), true);
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    true,
    "390px workspace tabs do not overflow horizontally",
  );
  await snapshot(page, "tabs-390");
  }

  // Worktree controls reuse the existing authenticated UI fixture, without native execution.
  const taskFixture = {
    id: "worktree-ui-fixture", userId, hostId, projectCwd: "/work/alpha",
    title: "A long isolated workspace title for truncation verification",
    branchName: null, worktreePath: null, tags: [], archived: false, pinned: false,
    createdAt: now, updatedAt: now, sessions: [],
  };
  let createCount = 0;
  await page.route("**/api/task-workspaces**", async route => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (pathname.endsWith("/worktree")) {
      await route.fulfill({ status: request.method() === "GET" ? 200 : 409,
        contentType: "application/json", body: JSON.stringify(request.method() === "GET"
          ? { gitContext: { state: "unbound", branch: null, path: null, changed: null } }
          : { code: "binding_conflict", error: "Fixture binding changed; refresh before continuing" }) });
    } else if (pathname === "/api/task-workspaces") {
      await route.fulfill({ contentType: "application/json", body: JSON.stringify({ taskWorkspaces: [taskFixture] }) });
    } else await route.fallback();
  });
  await page.route("**/api/hosts/*/git/worktrees?*", route => route.fulfill({
    contentType: "application/json", body: JSON.stringify({
      repoRoot: "/work/alpha", worktrees: [{ path: "/work/alpha/isolated-created", branch: "fixture-create",
        head: "abc", isMain: false, locked: false, prunable: false, bare: false }],
    }),
  }));
  await page.route("**/api/hosts/*/git/worktree", route => {
    createCount++;
    return route.fulfill({ contentType: "application/json", body: JSON.stringify({
      repoRoot: "/work/alpha", worktreePath: "/work/alpha/isolated-created", branch: "fixture-create",
    }) });
  });
  for (const locale of ["en-US", "zh-CN"]) {
    await page.evaluate(value => localStorage.setItem("codex.prefs.locale", value), locale);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.reload();
    await page.locator('[data-activity-id="workspaces"]').click();
    const item = page.locator('[data-task-workspace-id="worktree-ui-fixture"]');
    await item.waitFor();
    const dimensions = await item.evaluate(element => {
      const title = element.querySelector(".task-ws-item__title");
      const line = element.querySelector(".task-ws-worktree-control");
      return { titleTop: title.getBoundingClientRect().top, lineTop: line.getBoundingClientRect().top,
        titleOverflow: getComputedStyle(title).textOverflow };
    });
    assert.ok(dimensions.lineTop > dimensions.titleTop, "Git context occupies the second row");
    assert.equal(dimensions.titleOverflow, "ellipsis");
    await snapshot(page, `worktree-list-${locale}-1440`);
    const manage = item.locator(".task-ws-worktree-control button");
    await manage.click();
    const dialog = page.getByRole("dialog");
    await dialog.waitFor();
    assert.equal(await dialog.evaluate(element => element.parentElement.parentElement === document.body), true, "portal escapes rail");
    await page.keyboard.press("Shift+Tab");
    assert.equal(await dialog.evaluate(element => element.contains(document.activeElement)), true, "focus remains in dialog");
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await dialog.evaluate(element => element.getBoundingClientRect().right <= innerWidth), true);
    await snapshot(page, `worktree-dialog-${locale}-390`);
    if (locale === "en-US") {
      await dialog.locator('input:not([type="checkbox"])').fill("fixture-create");
      await dialog.locator('input[type="checkbox"]').check();
      await dialog.getByRole("button", { name: "Create and bind", exact: true }).click();
      await dialog.getByRole("alert").waitFor();
      assert.equal(createCount, 1);
      assert.equal(await dialog.getByRole("button", { name: "Create and bind", exact: true }).isDisabled(), true);
      assert.equal(await dialog.locator("select").inputValue(), "/work/alpha/isolated-created", "created checkout remains recoverable");
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
    assert.equal(await manage.evaluate(element => document.activeElement === element), true, "close restores trigger focus");
  }

  assert.deepEqual(errors, []);
  console.log(process.env.SMOKE_WORKTREE_ONLY === "1"
    ? "Worktree UI smoke passed: two-row context, desktop/mobile, English/Chinese, focus, creation conflict recovery."
    : "Workspace tabs smoke passed: 3 tabs, one live stream, reload restore, dormant fallback, terminal stop, worktree controls.");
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
  assert.match(path.basename(target), /^agent-workspace-tabs-smoke-/);
  await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
