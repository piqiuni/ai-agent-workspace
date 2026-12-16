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

const PROFILES = [
  { id: "iphone14", label: "iPhone 14 (390x844)", viewport: { width: 390, height: 844 }, deviceScaleFactor: 3 },
  { id: "android360", label: "Android (360x800)", viewport: { width: 360, height: 800 }, deviceScaleFactor: 2 },
];

function parseScreenshotDir(argv = process.argv.slice(2)) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--screenshot-dir") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) throw new Error("--screenshot-dir requires a directory path");
      return path.resolve(next);
    }
    if (arg.startsWith("--screenshot-dir=")) {
      const value = arg.slice("--screenshot-dir=".length).trim();
      if (!value) throw new Error("--screenshot-dir requires a directory path");
      return path.resolve(value);
    }
  }
  return process.env.SMOKE_SNAPSHOT_DIR ? path.resolve(process.env.SMOKE_SNAPSHOT_DIR) : null;
}

const requestedScreenshotDir = parseScreenshotDir();
const tempBase = await realpath(tmpdir());
const tempDataDir = await mkdtemp(path.join(tempBase, "agent-workspace-mobile-smoke-"));
const screenshotDir =
  requestedScreenshotDir ?? (await mkdtemp(path.join(tempBase, "agent-workspace-mobile-shots-")));
const cleanupScreenshotDir = requestedScreenshotDir === null;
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

function startHub(port, username, password) {
  const child = spawn(process.execPath, ["server/dist/index.js"], {
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(port),
      CODEX_HUB_DATA: tempDataDir,
      CODEX_HUB_ADMIN_USER: username,
      CODEX_HUB_ADMIN_PASSWORD: password,
      CODEX_HUB_SECRET: randomBytes(32).toString("hex"),
    },
    stdio: ["ignore", "inherit", "inherit"],
    windowsHide: true,
  });
  children.push(child);
  return child;
}

async function waitReady(url, child) {
  for (let attempt = 0; attempt < 90 && child.exitCode === null; attempt += 1) {
    const res = await fetch(url, { signal: AbortSignal.timeout(1_000) }).catch(() => null);
    if (res?.ok) return;
    await delay(100);
  }
  throw new Error(`Hub server did not become ready at ${url}`);
}

async function capture(page, name) {
  await mkdir(screenshotDir, { recursive: true });
  await page.screenshot({ path: path.join(screenshotDir, `${name}.png`) });
}

async function assertNoHorizontalOverflow(page, label) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  assert.ok(
    metrics.scrollWidth <= metrics.innerWidth + 1,
    `[${label}] horizontal overflow: scrollWidth=${metrics.scrollWidth} > innerWidth=${metrics.innerWidth}`,
  );
}

async function assertTouchTargets(page, selector, label, { minWidth = 44, minHeight = 44 } = {}) {
  const boxes = await page.locator(selector).evaluateAll((elements) =>
    elements
      .filter((el) => {
        const s = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return s.display !== "none" && s.visibility !== "hidden" && r.width > 0 && r.height > 0;
      })
      .map((el) => {
        const r = el.getBoundingClientRect();
        return {
          text: (el.getAttribute("aria-label") || el.textContent || el.className || "").trim().slice(0, 48),
          width: Math.round(r.width * 10) / 10,
          height: Math.round(r.height * 10) / 10,
        };
      }),
  );
  assert.ok(boxes.length > 0, `[${label}] expected at least one visible target for ${selector}`);
  for (const box of boxes) {
    assert.ok(
      box.width >= minWidth - 0.5 && box.height >= minHeight - 0.5,
      `[${label}] touch target below ${minWidth}x${minHeight}px for ${selector}: ${JSON.stringify(box)}`,
    );
  }
}

async function assertInputsAntiZoom(page, label) {
  const inputs = await page.evaluate(() => {
    const excluded = new Set(["checkbox", "radio", "range", "hidden", "file", "button", "submit", "reset"]);
    return Array.from(document.querySelectorAll("input, textarea, select"))
      .filter((el) => {
        if (el.tagName === "INPUT" && excluded.has((el.getAttribute("type") || "text").toLowerCase())) return false;
        const s = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return s.display !== "none" && s.visibility !== "hidden" && r.width > 0 && r.height > 0;
      })
      .map((el) => ({
        tag: el.tagName.toLowerCase(),
        cls: el.className || "",
        fontSize: Number.parseFloat(getComputedStyle(el).fontSize),
      }));
  });
  for (const input of inputs) {
    assert.ok(input.fontSize >= 16, `[${label}] input font-size < 16px: ${JSON.stringify(input)}`);
  }
}

async function assertSafeAreaCssRules(page, label) {
  const found = await page.evaluate(() => {
    const matched = { tabBar: false, moreSheet: false, composerZone: false };
    const visitRules = (rules) => {
      for (const rule of Array.from(rules || [])) {
        if ("cssRules" in rule && rule.cssRules) visitRules(rule.cssRules);
        const text = rule.cssText || "";
        if (!text.includes("safe-area-inset-bottom")) continue;
        if (text.includes(".mobile-tab-bar")) matched.tabBar = true;
        if (text.includes(".mobile-more-sheet")) matched.moreSheet = true;
        if (text.includes(".composer-zone")) matched.composerZone = true;
      }
    };
    for (const sheet of Array.from(document.styleSheets)) {
      try {
        visitRules(sheet.cssRules);
      } catch {
        // Ignore inaccessible stylesheets.
      }
    }
    return matched;
  });
  assert.equal(found.tabBar, true, `[${label}] .mobile-tab-bar must apply safe-area-inset-bottom`);
  assert.equal(found.moreSheet, true, `[${label}] .mobile-more-sheet must apply safe-area-inset-bottom`);
  assert.equal(found.composerZone, true, `[${label}] .composer-zone must apply safe-area-inset-bottom`);
}

function buildFixtureData(hostId) {
  const now = Date.now();
  const session = {
    id: "mobile-session-1",
    nativeId: "mobile-session-1",
    title: "Mobile usability check",
    hostId,
    hostName: "Mobile Studio",
    identityKey: `codex:${hostId}:mobile-session-1`,
    provider: "codex",
    status: "idle",
    cwd: "/work/mobile",
    updatedAt: now,
    createdAt: now - 120_000,
    model: "gpt-5-codex",
    reasoningEffort: "medium",
    preview: "Checking responsive code blocks and tables on phone viewports.",
    liveOwner: null,
    ownership: "hub-owned",
  };
  const markdown = [
    "Responsive layout check with wide code fence and table:",
    "",
    "```ts",
    "const extremelyLongIdentifierForMobileOverflowVerification = '0123456789abcdef0123456789abcdef0123456789abcdef';",
    "```",
    "",
    "| Host | Provider | Model | Input Tokens | Cached | Output | Estimated USD |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    "| Mobile Studio | codex | gpt-5-codex | 124,500 | 98,200 | 18,400 | $0.42 |",
  ].join("\n");
  const turns = [
    {
      id: "turn-mobile-1",
      status: "completed",
      startedAt: now - 60_000,
      completedAt: now - 55_000,
      items: [
        { id: "item-u1", type: "userMessage", text: "Verify mobile viewport, keyboard, touch targets, and markdown." },
        { id: "item-a1", type: "agentMessage", text: markdown },
      ],
    },
  ];
  return { session, turns };
}

async function attachFixtureRoutes(page, hostId, session, turns) {
  const sseSnapshot = `id: 1\nevent: snapshot\ndata: ${JSON.stringify({ session, turns, usage: null })}\n\n`;
  const jsonOk = (route, payload) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(payload) });

  await page.route("**/api/sessions*", async (route) => {
    const req = route.request();
    if (req.method() === "GET" && new URL(req.url()).pathname === "/api/sessions") {
      return jsonOk(route, { sessions: [session], warnings: [] });
    }
    return route.fallback();
  });

  await page.route("**/api/providers*", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    return jsonOk(route, {
      providers: [
        {
          hostId,
          provider: "codex",
          availability: "available",
          runtimeStatus: "online",
          version: "fixture",
          probe: null,
          capabilities: {
            discover: "supported",
            read: "supported",
            stream: "supported",
            send: "supported",
            interrupt: "supported",
            approval: "supported",
            fork: "unsupported",
            slash: "unsupported",
            mention: "unsupported",
            terminal: "unsupported",
          },
        },
      ],
    });
  });

  await page.route(`**/api/hosts/${hostId}/sessions/${session.id}/stream`, (route) =>
    route.fulfill({ status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" }, body: sseSnapshot }),
  );
  await page.route(`**/api/hosts/${hostId}/sessions/${session.id}`, (route) =>
    route.request().method() === "GET" ? jsonOk(route, { session, turns, nextCursor: null, usage: null }) : route.fallback(),
  );
  await page.route(`**/api/hosts/${hostId}/sessions`, (route) =>
    route.request().method() === "GET" ? jsonOk(route, { sessions: [session], nextCursor: null }) : route.fallback(),
  );
}

async function openFixtureSessionOnMobile(page, profileId) {
  const railToggle = page.locator(".workspace-header__rail");
  await railToggle.waitFor({ state: "visible" });
  await assertTouchTargets(page, ".workspace-header__rail", `${profileId}:header-rail`);
  await railToggle.tap();

  const drawer = page.locator(".rail--drawer");
  await drawer.waitFor({ state: "visible" });
  await assertInputsAntiZoom(page, `${profileId}:rail-drawer`);

  const workspaceBtn = drawer
    .locator('.paseo-workspace[data-managed="true"] .paseo-workspace__main')
    .filter({ hasText: "Alpha Mobile" })
    .first();
  await workspaceBtn.waitFor({ state: "visible" });
  await workspaceBtn.tap();

  await page.locator(".composer-input").waitFor({ state: "visible" });
  await page.locator(".md-fence").first().waitFor({ state: "visible" });
}

async function verifySoftKeyboardViewport(page, profile) {
  const initialVh = await page.evaluate(() =>
    getComputedStyle(document.documentElement).getPropertyValue("--mobile-vh").trim(),
  );
  assert.match(initialVh, /^\d+px$/, `[${profile.id}] expected numeric --mobile-vh, got "${initialVh}"`);

  const shrunkHeight = Math.round(profile.viewport.height * 0.56);
  const dispatchResize = (height) =>
    page.evaluate((nextHeight) => {
      const vv = window.visualViewport;
      if (vv) {
        Object.defineProperty(vv, "height", { configurable: true, get: () => nextHeight });
        Object.defineProperty(vv, "offsetTop", { configurable: true, get: () => 0 });
        vv.dispatchEvent(new Event("resize"));
      } else {
        window.dispatchEvent(new Event("resize"));
      }
    }, height);

  await dispatchResize(shrunkHeight);
  await delay(120);

  const kb = await page.evaluate(() => {
    const root = document.documentElement;
    const composer = document.querySelector(".composer-zone");
    const sendBtn = document.querySelector(".composer-actions .icon-button");
    const tabBar = document.querySelector(".mobile-tab-bar");
    return {
      vh: root.style.getPropertyValue("--mobile-vh").trim(),
      inset: Number.parseInt(root.style.getPropertyValue("--mobile-kb-inset"), 10),
      kbAttr: root.getAttribute("data-mobile-keyboard"),
      tabBarDisplay: tabBar ? getComputedStyle(tabBar).display : "",
      composerBottom: composer ? composer.getBoundingClientRect().bottom : 0,
      composerHeight: composer ? composer.getBoundingClientRect().height : 0,
      sendBottom: sendBtn ? sendBtn.getBoundingClientRect().bottom : 0,
    };
  });

  assert.equal(kb.vh, `${shrunkHeight}px`, `[${profile.id}] --mobile-vh did not track visualViewport shrink`);
  assert.ok(kb.inset > 100, `[${profile.id}] expected --mobile-kb-inset > 100, got ${kb.inset}`);
  assert.equal(kb.kbAttr, "open", `[${profile.id}] data-mobile-keyboard="open" not set`);
  assert.equal(kb.tabBarDisplay, "none", `[${profile.id}] bottom tab bar must hide while soft keyboard is open`);
  assert.ok(kb.composerHeight > 0 && kb.composerBottom <= shrunkHeight + 2, `[${profile.id}] composer clipped: ${JSON.stringify(kb)}`);
  assert.ok(kb.sendBottom <= shrunkHeight + 2, `[${profile.id}] send button clipped: ${JSON.stringify(kb)}`);
  await capture(page, `${profile.id}-dark-keyboard`);

  await dispatchResize(profile.viewport.height);
  await delay(120);
  const restored = await page.evaluate(() => ({
    kbAttr: document.documentElement.getAttribute("data-mobile-keyboard"),
    tabBarDisplay: getComputedStyle(document.querySelector(".mobile-tab-bar")).display,
  }));
  assert.equal(restored.kbAttr, null, `[${profile.id}] data-mobile-keyboard should clear on restore`);
  assert.equal(restored.tabBarDisplay, "grid", `[${profile.id}] bottom tab bar should restore`);
}

async function runProfileSuite(browserInstance, url, storageState, hostId, session, turns, profile) {
  const context = await browserInstance.newContext({
    storageState,
    viewport: profile.viewport,
    deviceScaleFactor: profile.deviceScaleFactor,
    hasTouch: true,
    isMobile: true,
  });

  try {
    await context.addInitScript(() => {
      localStorage.setItem("codex.prefs.locale", "en-US");
      localStorage.setItem("codex.prefs.theme", "dark");
    });

    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));

    await attachFixtureRoutes(page, hostId, session, turns);
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await page.locator(".activity-shell").waitFor();

    // Gate 1b & 7: Head metadata & safe-area CSS rules
    const headMeta = await page.evaluate(() => ({
      viewport: document.querySelector('meta[name="viewport"]')?.getAttribute("content") ?? "",
      manifest: document.querySelector('link[rel="manifest"]')?.getAttribute("href") ?? "",
    }));
    assert.match(headMeta.viewport, /viewport-fit=cover/i, `[${profile.id}] missing viewport-fit=cover`);
    assert.equal(headMeta.manifest, "/manifest.webmanifest", `[${profile.id}] missing manifest link`);
    await assertSafeAreaCssRules(page, profile.id);

    // Gate 3, 4, 5, 6 on live Sessions view with wide code & table
    await openFixtureSessionOnMobile(page, profile.id);
    await assertNoHorizontalOverflow(page, `${profile.id}:sessions-dark`);
    await assertTouchTargets(page, ".mobile-tab-bar__item", `${profile.id}:tab-bar`);
    await assertTouchTargets(
      page,
      ".composer-tools .icon-button, .composer-voice-trigger, .composer-actions .icon-button, .composer-tools .composer-chip",
      `${profile.id}:composer`,
    );
    await assertInputsAntiZoom(page, `${profile.id}:sessions-dark`);
    await capture(page, `${profile.id}-dark-sessions`);
    await verifySoftKeyboardViewport(page, profile);

    // Gate 2: Full touch traversal across every route and dialog
    await page.locator('[data-mobile-tab="orchestrate"]').tap();
    await page.locator('[data-activity-canvas="orchestrate"]').waitFor({ state: "visible" });
    await page.locator('[data-activity-canvas="orchestrate"] .activity-canvas-stack').waitFor({ state: "visible" });
    await assertNoHorizontalOverflow(page, `${profile.id}:orchestrate`);
    await assertTouchTargets(page, ".activity-canvas-header__back", `${profile.id}:orchestrate-back`);
    await assertInputsAntiZoom(page, `${profile.id}:orchestrate`);
    await capture(page, `${profile.id}-dark-orchestrate`);

    await page.locator('[data-mobile-tab="nodes"]').tap();
    await page.locator('[data-activity-canvas="nodes"]').waitFor({ state: "visible" });
    await page.locator('[data-activity-canvas="nodes"] .nodes-host-grid, [data-activity-canvas="nodes"] .nodes-pairing-grid').first().waitFor({ state: "visible" });
    await assertNoHorizontalOverflow(page, `${profile.id}:nodes`);
    await assertTouchTargets(page, ".activity-canvas-header__back", `${profile.id}:nodes-back`);
    await capture(page, `${profile.id}-dark-nodes`);

    await page.locator('[data-mobile-tab="inbox"]').tap();
    const inboxDialog = page.locator(".approval-inbox");
    await inboxDialog.waitFor({ state: "visible" });
    await assertNoHorizontalOverflow(page, `${profile.id}:inbox`);
    await assertTouchTargets(page, ".approval-inbox .dialog-head .icon-button", `${profile.id}:inbox-close`);
    await capture(page, `${profile.id}-dark-inbox`);
    await page.keyboard.press("Escape");
    await inboxDialog.waitFor({ state: "detached" });

    // MobileMoreSheet open, ARIA, focus trap/return, Escape & scrim dismissal
    const moreTab = page.locator('[data-mobile-tab="more"]');
    const sheet = page.locator('[data-testid="mobile-more-sheet"]');
    await moreTab.tap();
    await sheet.waitFor({ state: "visible" });
    assert.equal(await sheet.getAttribute("role"), "dialog");
    assert.equal(await sheet.getAttribute("aria-modal"), "true");
    assert.equal(await moreTab.getAttribute("aria-expanded"), "true");
    assert.equal(await sheet.evaluate((el) => el.contains(document.activeElement)), true);
    await assertTouchTargets(page, ".mobile-more-sheet__close", `${profile.id}:more-close`);
    await assertTouchTargets(page, ".mobile-more-sheet__item", `${profile.id}:more-items`, { minWidth: 44, minHeight: 48 });
    await assertNoHorizontalOverflow(page, `${profile.id}:more-sheet`);
    await capture(page, `${profile.id}-dark-more-sheet`);

    await page.keyboard.press("Escape");
    await sheet.waitFor({ state: "detached" });
    assert.equal(await moreTab.evaluate((el) => document.activeElement === el), true, `[${profile.id}] Escape focus return`);

    await moreTab.tap();
    await sheet.waitFor({ state: "visible" });
    await page.locator('[data-testid="mobile-more-sheet-scrim"]').tap({ position: { x: 16, y: 16 } });
    await sheet.waitFor({ state: "detached" });
    assert.equal(await moreTab.evaluate((el) => document.activeElement === el), true, `[${profile.id}] scrim focus return`);

    // Usage Analytics domain (mandatory full joint verification with #95 + #96)
    await moreTab.tap();
    await sheet.waitFor({ state: "visible" });
    const usageItem = page.locator('[data-mobile-more-item="usage"]');
    assert.equal(await usageItem.count(), 1, `[${profile.id}] Usage entry must appear in MobileMoreSheet`);
    await usageItem.tap();
    await sheet.waitFor({ state: "detached" });
    await page.locator('[data-activity-canvas="usage"]').waitFor({ state: "visible" });
    await page.locator('[data-testid="usage-analytics-view"]').waitFor({ state: "visible" });
    await page.locator('[data-testid="usage-quota-bar"], .usage-kpi-grid, .usage-banner').first().waitFor({ state: "visible" });
    assert.equal(await moreTab.evaluate((el) => el.classList.contains("is-active")), true);
    await assertNoHorizontalOverflow(page, `${profile.id}:usage`);
    await assertTouchTargets(page, ".activity-canvas-header__back", `${profile.id}:usage-back`);
    await assertTouchTargets(page, '[data-testid="usage-sync-button"], [data-testid="usage-settings-toggle"]', `${profile.id}:usage-actions`);
    await assertInputsAntiZoom(page, `${profile.id}:usage`);
    await capture(page, `${profile.id}-dark-usage`);

    // Extensions & Collab
    await moreTab.tap();
    await sheet.waitFor({ state: "visible" });
    await page.locator('[data-mobile-more-item="extensions"]').tap();
    await sheet.waitFor({ state: "detached" });
    await page.locator('[data-activity-canvas="extensions"]').waitFor({ state: "visible" });
    await page.locator('[data-activity-canvas="extensions"] .plugins-shell').waitFor({ state: "visible" });
    assert.equal(await moreTab.evaluate((el) => el.classList.contains("is-active")), true);
    await assertNoHorizontalOverflow(page, `${profile.id}:extensions`);
    await assertTouchTargets(page, ".activity-canvas-header__back", `${profile.id}:extensions-back`);
    await assertInputsAntiZoom(page, `${profile.id}:extensions`);
    await capture(page, `${profile.id}-dark-extensions`);

    // Settings drawer via More sheet
    await moreTab.tap();
    await sheet.waitFor({ state: "visible" });
    await page.locator('[data-mobile-more-item="settings"]').tap();
    await sheet.waitFor({ state: "detached" });
    const settingsDialog = page.locator(".settings-drawer");
    await settingsDialog.waitFor({ state: "visible" });
    await assertNoHorizontalOverflow(page, `${profile.id}:settings`);
    await assertTouchTargets(page, ".settings-head .icon-button", `${profile.id}:settings-close`);
    await assertInputsAntiZoom(page, `${profile.id}:settings`);
    await capture(page, `${profile.id}-dark-settings`);
    await page.locator(".settings-head .icon-button").tap();
    await settingsDialog.waitFor({ state: "detached" });

    // Return to Sessions + light theme pass (Sessions, More sheet, Usage)
    await page.locator('[data-mobile-tab="sessions"]').tap();
    await page.locator('[data-sessions-keepalive="true"]').waitFor({ state: "visible" });
    await assertNoHorizontalOverflow(page, `${profile.id}:sessions-return`);

    await page.evaluate(() => {
      localStorage.setItem("codex.prefs.theme", "light");
      document.documentElement.dataset.theme = "light";
      document.documentElement.style.colorScheme = "light";
    });
    await delay(100);
    await assertNoHorizontalOverflow(page, `${profile.id}:sessions-light`);
    await capture(page, `${profile.id}-light-sessions`);

    await moreTab.tap();
    await sheet.waitFor({ state: "visible" });
    await assertNoHorizontalOverflow(page, `${profile.id}:more-sheet-light`);
    await capture(page, `${profile.id}-light-more-sheet`);
    await page.locator('[data-mobile-more-item="usage"]').tap();
    await sheet.waitFor({ state: "detached" });
    await page.locator('[data-activity-canvas="usage"]').waitFor({ state: "visible" });
    await page.locator('[data-testid="usage-quota-bar"], .usage-kpi-grid, .usage-banner').first().waitFor({ state: "visible" });
    await assertNoHorizontalOverflow(page, `${profile.id}:usage-light`);
    await capture(page, `${profile.id}-light-usage`);

    assert.deepEqual(errors, [], `[${profile.id}] unexpected pageerror(s): ${errors.join("; ")}`);
    console.log(`[smoke-mobile] PASS ${profile.label} (usageDomain=verified)`);
  } finally {
    await context.close();
  }
}

try {
  const hubPort = await freePort();
  const url = `http://127.0.0.1:${hubPort}`;
  const username = "mobile-usability-smoke";
  const password = randomBytes(24).toString("hex");
  const hub = startHub(hubPort, username, password);
  await waitReady(`${url}/api/health`, hub);

  // Gate 1a: PWA manifest & Service Worker HTTP checks
  const manifestRes = await fetch(`${url}/manifest.webmanifest`);
  assert.equal(manifestRes.status, 200, "GET /manifest.webmanifest must return 200");
  const manifest = await manifestRes.json();
  assert.ok(typeof manifest.name === "string" && manifest.name.length > 0, "manifest.name required");
  assert.ok(typeof manifest.start_url === "string" && manifest.start_url.length > 0, "manifest.start_url required");
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length > 0, "manifest.icons required");

  const swRes = await fetch(`${url}/sw.js`);
  assert.equal(swRes.status, 200, "GET /sw.js must return 200");
  assert.match((swRes.headers.get("content-type") || "").toLowerCase(), /javascript/);

  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || "msedge" });
  const setup = await browser.newContext();
  assert.ok((await setup.request.post(`${url}/api/auth/login`, { data: { username, password } })).ok());
  const hostRes = await setup.request.post(`${url}/api/hosts`, {
    data: { name: "Mobile Studio", kind: "ws", wsUrl: "ws://127.0.0.1:9" },
  });
  assert.ok(hostRes.ok());
  const hostId = (await hostRes.json()).host.id;
  assert.ok(
    (
      await setup.request.post(`${url}/api/projects/import`, {
        data: { name: "Alpha Mobile", workspaces: [{ hostId, cwd: "/work/mobile" }] },
      })
    ).ok(),
  );
  const storageState = await setup.storageState();
  await setup.close();

  const { session, turns } = buildFixtureData(hostId);
  for (const profile of PROFILES) {
    await runProfileSuite(browser, url, storageState, hostId, session, turns, profile);
  }
  console.log(`[smoke-mobile] ALL 8 GATES PASSED across ${PROFILES.map((p) => p.id).join(", ")}. Screenshots: ${screenshotDir}`);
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
  const targetData = await realpath(tempDataDir);
  assert.equal(path.dirname(targetData), tempBase);
  assert.match(path.basename(targetData), /^agent-workspace-mobile-smoke-/);
  await rm(targetData, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  if (cleanupScreenshotDir) {
    const targetShots = await realpath(screenshotDir);
    assert.equal(path.dirname(targetShots), tempBase);
    assert.match(path.basename(targetShots), /^agent-workspace-mobile-shots-/);
    await rm(targetShots, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
