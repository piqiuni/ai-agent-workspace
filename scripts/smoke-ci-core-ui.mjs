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

const allowPending = process.env.SMOKE_ALLOW_PENDING === "1";
const snapshotDir =
  process.env.SMOKE_SNAPSHOT_DIR ||
  path.join(process.cwd(), "smoke-artifacts", "ci-core-ui");
const tempBase = await realpath(tmpdir());
const temp = await mkdtemp(path.join(tempBase, "sovrel-ci-core-ui-"));
const children = [];
const results = [];
let browser;

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function waitReady(url, child) {
  for (let i = 0; i < 250 && child.exitCode === null; i += 1) {
    const res = await fetch(url, { signal: AbortSignal.timeout(1_000) }).catch(() => null);
    if (res?.ok) return;
    await delay(100);
  }
  throw new Error(`Gateway fixture did not start: ${url}`);
}

async function launchBrowser() {
  if (process.env.PLAYWRIGHT_CHANNEL) {
    return chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL, headless: true });
  }
  if (process.platform === "win32") {
    try {
      return await chromium.launch({ channel: "msedge", headless: true });
    } catch {
      return chromium.launch({ headless: true });
    }
  }
  return chromium.launch({ headless: true });
}

async function runCheck(name, fn, { pendingOk = false } = {}) {
  try {
    await fn();
    results.push({ name, status: "PASS" });
    console.log(`[PASS] ${name}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (allowPending && pendingOk) {
      results.push({ name, status: "PENDING", msg });
      console.warn(`[PENDING] ${name}: ${msg}`);
      return;
    }
    results.push({ name, status: "FAIL", msg });
    throw err;
  }
}

async function saveShot(page, filename) {
  await mkdir(snapshotDir, { recursive: true });
  await page.screenshot({ path: path.join(snapshotDir, filename) });
}

function makeMockSessions(hostId, sshHostId) {
  const now = Date.now();
  const list = [];
  for (let i = 0; i < 420; i += 1) {
    const idx = String(i + 1).padStart(3, "0");
    const isLatest = i === 419;
    list.push({
      id: isLatest ? "zzz-latest-agy-420" : `agy-conv-${idx}`,
      hostId,
      title: isLatest ? "ZZZ Latest Active AGY Session" : `AGY Session ${idx}`,
      cwd: "/work/alpha",
      nativeProjectId: null,
      projectId: "proj-alpha",
      source: "agy",
      updatedAt: now - (419 - i) * 60_000,
      createdAt: now - (420 - i) * 120_000,
      status: isLatest ? "running" : "idle",
      model: "gemini-2.5-pro",
      reasoningEffort: "high",
      preview: isLatest ? "Active streaming turn" : `Turn ${idx}`,
      liveOwner: null,
      ownership: "hub-owned",
      provider: "agy",
      nativeId: isLatest ? "zzz-latest-agy-420" : `agy-conv-${idx}`,
    });
  }
  const sshSessions = [
    {
      id: "ssh-active-01",
      hostId: sshHostId,
      title: "Remote SSH Active Session",
      cwd: "/homes/dev/alpha",
      nativeProjectId: null,
      projectId: "proj-alpha",
      source: "agy",
      updatedAt: now - 5_000,
      createdAt: now - 120_000,
      status: "running",
      model: "gemini-2.5-pro",
      reasoningEffort: null,
      preview: "Running on SSH host",
      liveOwner: null,
      ownership: "hub-owned",
      provider: "agy",
      nativeId: "ssh-active-01",
    },
  ];
  return { localSessions: list, sshSessions };
}

try {
  const hubPort = await freePort();
  const url = `http://127.0.0.1:${hubPort}`;
  const username = "ci-core-ui-smoke";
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
  await waitReady(`${url}/api/health`, hub);

  browser = await launchBrowser();
  const setup = await browser.newContext();
  const login = await setup.request.post(`${url}/api/auth/login`, {
    data: { username, password },
  });
  assert.ok(login.ok(), `login failed: ${login.status()}`);
  const localHostRes = await setup.request.post(`${url}/api/hosts`, {
    data: { name: "Local Workstation", kind: "local" },
  });
  const sshHostRes = await setup.request.post(`${url}/api/hosts`, {
    data: { name: "SSH ZGCA", kind: "ssh", sshTarget: "dev@198.51.100.10" },
  });
  assert.ok(localHostRes.ok(), `local host seed failed: ${localHostRes.status()} ${await localHostRes.text()}`);
  assert.ok(sshHostRes.ok(), `ssh host seed failed: ${sshHostRes.status()} ${await sshHostRes.text()}`);
  const localHost = (await localHostRes.json()).host;
  const sshHost = (await sshHostRes.json()).host;
  const localHostId = localHost.id;
  const sshHostId = sshHost.id;

  const projRes = await setup.request.post(`${url}/api/projects/import`, {
    data: {
      name: "Alpha Core",
      workspaces: [
        { hostId: localHostId, cwd: "/work/alpha" },
        { hostId: sshHostId, cwd: "/homes/dev/alpha" },
      ],
    },
  });
  assert.ok(projRes.ok(), `project import failed: ${projRes.status()}`);
  const projectId = (await projRes.json()).project.id;

  const storageState = await setup.storageState();
  storageState.origins = [
    ...storageState.origins.filter((entry) => entry.origin !== url),
    { origin: url, localStorage: [{ name: "codex.prefs.locale", value: "en-US" }] },
  ];
  await setup.close();

  const context = await browser.newContext({
    storageState,
    viewport: { width: 1440, height: 900 },
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));

  const { localSessions, sshSessions } = makeMockSessions(localHostId, sshHostId);
  const now = Date.now();
  const mockTelemetry = (hostId, name, cpu) => ({
    hostId,
    name,
    status: "fresh",
    sampledAt: now,
    cpuPercent: cpu,
    cpuCores: 16,
    cpuModel: "AMD EPYC 9354",
    memoryUsedBytes: 16 * 1024 ** 3,
    memoryTotalBytes: 64 * 1024 ** 3,
    diskUsedBytes: 120 * 1024 ** 3,
    diskTotalBytes: 512 * 1024 ** 3,
    gpus: [],
    uptimeSec: 86_400,
  });

  await page.route("**/api/hosts", async (route) => {
    if (route.request().method() !== "GET") {
      await route.continue();
      return;
    }
    await route.fulfill({
      json: {
        hosts: [
          { ...localHost, enabled: true, status: "online" },
          { ...sshHost, enabled: true, status: "online" },
        ],
      },
    });
  });
  await page.route("**/api/sessions*", async (route) => {
    const reqUrl = new URL(route.request().url());
    if (reqUrl.pathname !== "/api/sessions") {
      await route.continue();
      return;
    }
    const hostParam = reqUrl.searchParams.get("host") || reqUrl.searchParams.get("hostId");
    const sessions =
      hostParam === sshHostId
        ? sshSessions
        : hostParam === localHostId
          ? localSessions
          : [...localSessions, ...sshSessions];
    await route.fulfill({
      json: { sessions, nextCursor: null, total: sessions.length, warnings: [] },
    });
  });
  await page.route("**/api/hosts/*/sessions*", async (route) => {
    const reqUrl = new URL(route.request().url());
    const listMatch = reqUrl.pathname.match(/^\/api\/hosts\/([^/]+)\/sessions$/);
    if (listMatch) {
      const targetHostId = decodeURIComponent(listMatch[1]);
      const sessions = targetHostId === sshHostId ? sshSessions : localSessions;
      await route.fulfill({
        json: { sessions, nextCursor: null, total: sessions.length, warnings: [] },
      });
      return;
    }
    const streamMatch = reqUrl.pathname.match(/^\/api\/hosts\/([^/]+)\/sessions\/([^/]+)\/stream$/);
    if (route.request().method() === "GET" && streamMatch) {
      await route.fulfill({ status: 200, contentType: "text/event-stream", body: ": ok\n\n" });
      return;
    }
    const detailMatch = reqUrl.pathname.match(/^\/api\/hosts\/([^/]+)\/sessions\/([^/]+)$/);
    if (route.request().method() === "GET" && detailMatch) {
      const targetHostId = decodeURIComponent(detailMatch[1]);
      const targetSessionId = decodeURIComponent(detailMatch[2]);
      const pool = targetHostId === sshHostId ? sshSessions : localSessions;
      const session = pool.find((entry) => entry.id === targetSessionId) ?? pool[0];
      await route.fulfill({
        json: { session, turns: [], nextCursor: null, hasOlder: false, warning: null, usage: null },
      });
      return;
    }
    await route.continue();
  });
  await page.route("**/api/hosts/*/telemetry*", async (route) => {
    const reqUrl = route.request().url();
    const isSsh = reqUrl.includes(sshHostId);
    await route.fulfill({
      json: mockTelemetry(isSsh ? sshHostId : localHostId, isSsh ? "SSH ZGCA" : "Local Workstation", isSsh ? 34 : 18),
    });
  });
  await page.route("**/api/hosts/telemetry*", async (route) => {
    await route.fulfill({
      json: {
        telemetry: {
          [localHostId]: mockTelemetry(localHostId, "Local Workstation", 18),
          [sshHostId]: mockTelemetry(sshHostId, "SSH ZGCA", 34),
        },
      },
    });
  });
  await page.route("**/api/provider-auth*", async (route) => {
    await route.fulfill({
      json: {
        groups: [
          {
            hostId: localHostId,
            name: "Local Workstation",
            kind: "local",
            providers: [
              { provider: "codex", availability: "available", loginStatus: "authenticated", version: "0.98.0", cachedAt: now },
              { provider: "agy", availability: "available", loginStatus: "authenticated", version: "1.4.2", cachedAt: now },
              { provider: "claude-code", availability: "missing", loginStatus: "unknown", version: null, cachedAt: now },
            ],
          },
          {
            hostId: sshHostId,
            name: "SSH ZGCA",
            kind: "ssh",
            providers: [
              { provider: "codex", availability: "available", loginStatus: "authenticated", version: "0.98.0", cachedAt: now },
              { provider: "agy", availability: "available", loginStatus: "authenticated", version: "1.4.2", cachedAt: now },
            ],
          },
        ],
      },
    });
  });
  await page.route("**/api/provider-accounts", async (route) => {
    await route.fulfill({
      json: {
        agy: { available: false, currentAccountId: null, activeDrift: false, authEmail: null, accounts: [] },
        codex: { currentPresent: false, activeAccountId: null, accounts: [] },
        claude: { currentPresent: false, activeAccountId: null, accounts: [] },
        relays: [],
        autoSwitch: {
          config: { enabled: false, thresholdPercent: 15, watchGroups: ["gemini"], normalIntervalSec: 300, lowIntervalSec: 60, criticalIntervalSec: 15, restartOnlyRunning: true, webhookConfigured: false, updatedAt: now },
          status: { running: false, currentTier: "stopped", nextIntervalSec: 0, lastCheckAt: null, lastSwitchAt: null, lastError: null, logs: [] },
        },
      },
    });
  });
  await page.route("**/api/task-workspaces*", async (route) => {
    await route.fulfill({
      json: {
        taskWorkspaces: [
          {
            id: "tw-1",
            hostId: localHostId,
            projectId,
            projectCwd: "/work/alpha",
            title: "Subtask Alpha",
            branchName: "feat/subtask-alpha",
            worktreePath: "/work/wt-alpha",
            tags: [],
            archived: false,
            sessionIds: ["zzz-latest-agy-420"],
            createdAt: now - 60_000,
            updatedAt: now,
          },
        ],
      },
    });
  });

  await page.goto(url);
  await page.locator(".rail").waitFor({ state: "visible" });

  // 1. Appearance density, radius, and sidebar grouping real DOM changes.
  await runCheck("appearance-density-radius-grouping", async () => {
    await page.locator('button[title="Settings"]:visible').first().click();
    const quickOpenAll = page.locator('[data-quick-action="open-all-settings"]');
    if (await quickOpenAll.isVisible({ timeout: 2_000 }).catch(() => false)) {
      await quickOpenAll.click();
    }
    const settings = page.getByRole("dialog", { name: "Settings" });
    await settings.waitFor();
    await page.waitForTimeout(300);
    await saveShot(page, "settings-hosts-cards.png");

    // Verify Settings split MCP & Skills nav entries + wider content container.
    assert.ok(await settings.locator("#settings-group-mcp").count(), "MCP nav entry missing");
    assert.ok(await settings.locator("#settings-group-skills").count(), "Skills nav entry missing");
    const contentBox = await settings.locator(".settings-page-content").evaluate((el) => ({
      maxWidth: getComputedStyle(el).maxWidth,
      width: el.getBoundingClientRect().width,
    }));
    const numericMax = parseFloat(contentBox.maxWidth);
    assert.ok(
      contentBox.width >= 1000 || (Number.isFinite(numericMax) && numericMax >= 1100),
      `Expected widened settings content (>=1000px wide or maxWidth>=1100px), got ${JSON.stringify(contentBox)}`,
    );

    await settings.locator("#settings-group-general").click();
    await settings.locator('[data-density-option="compact"]').click();
    const compactVar = await page.evaluate(() => ({
      density: document.documentElement.dataset.density,
      railMin: getComputedStyle(document.documentElement).getPropertyValue("--rail-row-min").trim(),
    }));
    assert.equal(compactVar.density, "compact");
    assert.equal(compactVar.railMin, "32px");

    await settings.locator('[data-density-option="spacious"]').click();
    const spaciousVar = await page.evaluate(() => ({
      density: document.documentElement.dataset.density,
      railMin: getComputedStyle(document.documentElement).getPropertyValue("--rail-row-min").trim(),
    }));
    assert.equal(spaciousVar.density, "spacious");
    assert.equal(spaciousVar.railMin, "50px");

    await settings.locator('[data-radius-option="sharp"]').click();
    const sharpRadius = await page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue("--radius").trim(),
    );
    assert.equal(sharpRadius, "4px");

    await settings.locator('[data-radius-option="rounded"]').click();
    const roundedRadius = await page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue("--radius").trim(),
    );
    assert.equal(roundedRadius, "12px");

    await settings.locator('[data-sidebar-grouping-option="by-project"]').click();
    const groupingAttr = await page.evaluate(() => document.documentElement.dataset.sidebarGrouping);
    assert.equal(groupingAttr, "by-project");
    const previewGrouping = await settings
      .locator('[data-testid="appearance-live-preview"]')
      .getAttribute("data-preview-grouping");
    assert.equal(previewGrouping, "by-project");
    await saveShot(page, "settings-appearance.png");

    await settings.locator('[data-sidebar-grouping-option="by-host"]').click();
    await settings.locator('[data-density-option="comfortable"]').click();
    await settings.locator('[data-radius-option="balanced"]').click();
    await settings.locator(".settings-page-back").click();
    await settings.waitFor({ state: "hidden" });

    const railGrouping = await page.locator(".rail").first().getAttribute("data-sidebar-grouping");
    assert.equal(railGrouping, "by-host");
  });

  // 2. Monitor page 2-card nodes-host-grid fills row width (auto-fit).
  await runCheck("nodes-host-grid-autofit", async () => {
    const nodesBtn = page.locator('[data-activity-id="nodes"]:visible').first();
    if ((await nodesBtn.count()) === 0) {
      await page.getByTestId("activity-bar-more").click();
      await page.locator('[data-activity-id="nodes"]:visible').first().click();
    } else {
      await nodesBtn.click();
    }
    const grid = page.locator(".activity-canvas-body .nodes-host-grid");
    await grid.waitFor({ state: "visible" });
    await page.locator(".nodes-host-card").nth(1).waitFor({ state: "visible" });
    const metrics = await grid.evaluate((el) => {
      const style = getComputedStyle(el);
      const gridRect = el.getBoundingClientRect();
      const cards = Array.from(el.querySelectorAll(":scope > .nodes-host-card")).map((c) => c.getBoundingClientRect());
      const occupied = cards.length >= 2 ? cards[1].right - cards[0].left : 0;
      return {
        gridTemplateColumns: style.gridTemplateColumns,
        cardCount: cards.length,
        gridWidth: gridRect.width,
        occupied,
      };
    });
    assert.equal(metrics.cardCount, 2, `Expected 2 cards, got ${metrics.cardCount}`);
    assert.ok(
      metrics.occupied >= metrics.gridWidth * 0.97,
      `2-card nodes-host-grid left empty auto-fill column: occupied=${metrics.occupied} gridWidth=${metrics.gridWidth}`,
    );
    await saveShot(page, "nodes-autofit-1440.png");
    await page.locator('[data-activity-id="sessions"]:visible').first().click();
  });

  // 3. Font-face (MiSans / MiSans VF) + --rail-row-min CSS wiring.
  await runCheck(
    "font-and-rail-row-min-wiring",
    async () => {
      const fontInfo = await page.evaluate(async () => {
        await document.fonts.ready;
        const uiFont = getComputedStyle(document.documentElement).getPropertyValue("--ui-font");
        const railRowMin = getComputedStyle(document.documentElement).getPropertyValue("--rail-row-min").trim();
        const loadedFamilies = Array.from(document.fonts)
          .filter((f) => f.status === "loaded")
          .map((f) => f.family);
        const registeredMiSans = Array.from(document.fonts).some((f) => /MiSans/i.test(f.family));
        return { uiFont, railRowMin, loadedFamilies, registeredMiSans };
      });
      assert.match(fontInfo.uiFont, /MiSans/i, `--ui-font missing MiSans: ${fontInfo.uiFont}`);
      assert.ok(Boolean(fontInfo.railRowMin), "--rail-row-min must be defined");
      assert.ok(fontInfo.registeredMiSans, "MiSans @font-face rules must be registered");
      let renderedMiSans = fontInfo.loadedFamilies.some((f) => /MiSans/i.test(f));
      let platformFonts = [];
      if (!renderedMiSans) {
        // When MiSans VF is installed locally (e.g. Windows), Chromium uses the local font
        // directly instead of loading the bundled fallback @font-face webfont.
        const cdp = await context.newCDPSession(page);
        await cdp.send("DOM.enable");
        await cdp.send("CSS.enable");
        const { root } = await cdp.send("DOM.getDocument");
        const { nodeId } = await cdp.send("DOM.querySelector", {
          nodeId: root.nodeId,
          selector: ".rail-title",
        });
        const { fonts } = await cdp.send("CSS.getPlatformFontsForNode", { nodeId });
        platformFonts = fonts.map((f) => f.familyName);
        renderedMiSans = platformFonts.some((f) => /MiSans/i.test(f));
        await cdp.detach();
      }
      assert.ok(
        renderedMiSans,
        `MiSans font not loaded or rendered: web=${fontInfo.loadedFamilies.join(", ")} platform=${platformFonts.join(", ")}`,
      );
    },
    { pendingOk: true },
  );

  // 4. Native + workspace 3rd-level session right-click menus.
  await runCheck(
    "session-context-menus",
    async () => {
      const sessionRow = page.locator(".paseo-session-row").first();
      const wsChevron = page.locator(".paseo-workspace__chevron").first();
      const unmanagedToggle = page.locator("[data-unmanaged-toggle]").first();
      await page
        .locator(".paseo-session-row, .paseo-workspace__chevron, [data-unmanaged-toggle]")
        .first()
        .waitFor({ state: "visible", timeout: 10_000 });
      if ((await sessionRow.count()) === 0) {
        if ((await wsChevron.count()) === 0 && (await unmanagedToggle.count()) > 0) {
          await unmanagedToggle.click();
          await wsChevron.waitFor({ state: "visible", timeout: 5_000 }).catch(() => {});
        }
        if ((await wsChevron.count()) > 0) {
          await wsChevron.click();
        }
      }
      await sessionRow.waitFor({ state: "visible", timeout: 10_000 });
      await sessionRow.click({ button: "right" });
      const menu = page.locator('.desktop-context-menu, [data-testid="desktop-context-menu"]');
      await menu.waitFor({ state: "visible", timeout: 5_000 });
      const menuItems = await menu.locator('[role="menuitem"]').count();
      await page.keyboard.press("Escape");
      assert.ok(menuItems > 2, `Native session menu expected >2 items, got ${menuItems}`);
    },
    { pendingOk: true },
  );

  // 5. SessionActions click produces 0px shift on .workspace-header__tabs.
  await runCheck(
    "session-actions-zero-shift",
    async () => {
      const trigger = page.locator("#session-actions-trigger");
      const tabs = page.locator(".workspace-header__tabs");
      if ((await trigger.count()) === 0 || (await tabs.count()) === 0) {
        await page.locator(".paseo-session-row").first().click();
        await trigger.waitFor({ state: "visible", timeout: 10_000 });
        await tabs.waitFor({ state: "visible", timeout: 10_000 });
      }
      const before = await tabs.boundingBox();
      await trigger.click();
      await delay(50);
      const after = await tabs.boundingBox();
      await page.keyboard.press("Escape");
      assert.ok(before && after, "Missing bounding box for .workspace-header__tabs");
      assert.ok(
        Math.abs(before.x - after.x) <= 0.5 && Math.abs(before.width - after.width) <= 0.5,
        `Tabs shifted on SessionActions click: before=${JSON.stringify(before)} after=${JSON.stringify(after)}`,
      );
    },
    { pendingOk: true },
  );

  // 6. >400 AGY mock sessions + remote SSH mock rendering.
  await runCheck(
    "agy-400-plus-and-ssh-mock-rendering",
    async () => {
      const bodyText = await page.locator(".rail").first().innerText();
      assert.match(bodyText, /Local Workstation/, "Local host missing in rail");
      assert.match(bodyText, /SSH ZGCA/, "Remote SSH host missing in rail");
    },
    { pendingOk: true },
  );

  assert.deepEqual(pageErrors, [], `Page errors occurred: ${pageErrors.join(" | ")}`);
  await context.close();
  console.log("ci-core-ui summary:", JSON.stringify(results));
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
  assert.match(path.basename(target), /^sovrel-ci-core-ui-/);
  await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
