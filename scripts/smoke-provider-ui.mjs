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
const temp = await mkdtemp(path.join(tempBase, "agent-workspace-provider-ui-"));
const children = [];
let browser;
let agentPoll;

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function start(entry, env, ipc = false) {
  const child = spawn(process.execPath, [entry], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "inherit", "inherit", ...(ipc ? ["ipc"] : [])],
    windowsHide: true,
  });
  children.push(child);
  return child;
}

async function snapshot(page, name) {
  const dir = process.env.SMOKE_SNAPSHOT_DIR;
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, `${name}.png`) });
}

async function ready(url, child) {
  for (let attempt = 0; attempt < 80 && child.exitCode === null; attempt++) {
    const response = await fetch(url, { signal: AbortSignal.timeout(1_000) }).catch(() => null);
    if (response?.ok) return;
    await delay(100);
  }
  throw new Error(`Fixture did not start: ${url}`);
}

async function mockOnboardingProject(context) {
  await context.route("**/api/projects", async (route) => {
    if (
      route.request().method() !== "GET" ||
      new URL(route.request().url()).pathname !== "/api/projects"
    ) {
      await route.fallback();
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        projects: [
          {
            id: "provider-onboarding-project",
            name: "Provider onboarding",
            workspaces: [],
          },
        ],
      }),
    });
  });
}

async function verifyPage(browser, url, storageState, hosts, width, fixture) {
  const context = await browser.newContext({
    storageState,
    viewport: { width, height: width === 390 ? 844 : 900 },
  });
  try {
    await mockOnboardingProject(context);
    const page = await context.newPage();
    page.setDefaultTimeout(12_000);
    const errors = [];
    let messagePosts = 0;
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("**/api/hosts/**/messages", async (route) => {
      if (route.request().method() === "POST") messagePosts++;
      await route.abort();
    });
    await page.goto(url);
    const workbench = page.locator(".workbench");
    const empty = workbench.locator(".workbench-empty");
    await empty.waitFor();
    const guide = empty.locator(".workbench-guide");
    await guide.waitFor();
    const guideHead = await guide.locator(".workbench-guide__head").innerText();
    assert.match(guideHead, /Start a workspace/);
    assert.match(guideHead, /All hosts/);
    assert.equal(await guide.locator(".workbench-guide__step").count(), 3);
    assert.equal(await guide.locator(".button--accent").count(), 1);
    assert.equal(
      await guide.getByRole("button", { name: "New session", exact: true }).count(),
      1,
    );
    assert.equal(
      await guide.getByRole("button", { name: "Add Host", exact: true }).count(),
      1,
      "the setup guide offers Host recovery",
    );
    assert.equal(await workbench.locator(".workspace-tab").count(), 0);
    assert.equal(await empty.locator(".recent-sessions").count(), 0);
    assert.equal(await workbench.locator(".composer-zone").count(), 0);
    if (width === 390) {
      await page.locator(".workspace-header__rail").click();
    }
    await page
      .locator("aside.rail:visible")
      .getByRole("tab", { name: "Sessions" })
      .click();
    await page
      .locator('.rail-list:visible button.session-row[title="Resource baseline conversation"]')
      .first()
      .click();
    await empty.waitFor({ state: "detached" });
    await workbench.locator(".composer-zone").waitFor();
    if (width === 390) {
      await page
        .locator(".workspace-tabs__trigger-title")
        .filter({ hasText: "Resource baseline conversation" })
        .waitFor();
    } else {
      await page
        .locator(".workspace-tab.is-active .workspace-tab__title")
        .filter({ hasText: "Resource baseline conversation" })
        .waitFor();
    }
    assert.equal(
      await page.locator(".inspector-switch__button").count(),
      3,
      "Changes, Terminal, and Preview remain directly switchable",
    );
    assert.equal(
      await page.locator(".workspace-header__actions .icon-button").count(),
      width === 390 ? 5 : 4,
      width === 390
        ? "phone header keeps Settings with the other Workspace actions"
        : "session actions, approvals, Tasks, and Worker remain available",
    );
    if (width !== 390) {
      assert.equal(
        await page.locator('.rail-hostbar button[aria-label="Settings"]').count(),
        1,
        "the visible rail keeps Settings available",
      );
    }
    if (width === 390) {
      assert.equal(
        await page.locator(".inspector-switch").isVisible(),
        true,
        "phone header keeps the inspector switch reachable",
      );
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true,
        "phone header and tab strip must not overflow",
      );
    }
    const moreActions = page.getByRole("button", { name: "More session actions", exact: true });
    await moreActions.click();
    const actionMenu = page.locator("#session-actions-menu");
    await actionMenu.waitFor();
    assert.equal(await actionMenu.getAttribute("role"), null);
    assert.equal(
      await actionMenu.locator("button").count(),
      3,
      "the inspector owns artifacts and terminal; the menu keeps session actions",
    );
    assert.deepEqual(
      await actionMenu.locator("button").evaluateAll((buttons) =>
        buttons.map((button) => button.textContent?.trim()),
      ),
      ["Fork conversation", "Web services", "Show activity"],
    );
    assert.equal(await actionMenu.getByText("Show artifacts").count(), 0);
    assert.equal(await actionMenu.getByText("Show terminal").count(), 0);
    assert.equal(await moreActions.getAttribute("aria-expanded"), "true");
    await page.keyboard.press("Escape");
    await actionMenu.waitFor({ state: "detached" });
    assert.equal(
      await moreActions.evaluate((element) => document.activeElement === element),
      true,
    );
    if (width !== 390) {
      const selectedTitle = page.locator(".rail .session-row--selected .session-title");
      await selectedTitle.waitFor();
      assert.equal(
        await selectedTitle.evaluate((element) => getComputedStyle(element).fontWeight),
        "500",
      );
    }
    await snapshot(page, `session-${width}`);
    await page.waitForTimeout(300);
    await page.reload();
    await workbench.locator(".composer-zone").waitFor();
    if (width === 390) {
      await page
        .locator(".workspace-tabs__trigger-title")
        .filter({ hasText: "Resource baseline conversation" })
        .waitFor();
      assert.match(
        await page.locator(".workspace-tabs__trigger").innerText(),
        /1 open/,
        "reload restores the compact active tab",
      );
    } else {
      await page
        .locator(".workspace-tab.is-active .workspace-tab__title")
        .filter({ hasText: "Resource baseline conversation" })
        .waitFor();
      assert.equal(
        await page.locator(".workspace-tab").count(),
        1,
        "reload restores the active session tab",
      );
    }
    if (width !== 390) {
      await page.locator('.rail-hostbar button[aria-label="Settings"]').click();
      const settings = page.getByRole("dialog", { name: "Settings" });
      await settings.waitFor();
      await settings.getByRole("button", { name: "Edit Disabled fixture" }).click();
      const disabledHostDialog = page.getByRole("dialog", { name: "Edit host" });
      await disabledHostDialog.waitFor();
      const enableDisabledHost = disabledHostDialog.getByRole("button", {
        name: "Enable Disabled fixture",
      });
      assert.equal(await enableDisabledHost.getAttribute("aria-pressed"), "false");
      assert.equal(await enableDisabledHost.isVisible(), true);
      await disabledHostDialog.getByRole("button", { name: "Close host dialog" }).click();
    }

    const [descriptorResponse] = await Promise.all([
      page.waitForResponse((response) => new URL(response.url()).pathname === "/api/providers"),
      workbench.getByRole("button", { name: "New session", exact: true }).click(),
    ]);
    const dialog = page.getByRole("dialog", { name: "New session" });
    await dialog.waitFor();
    const provider = dialog.getByLabel("Provider", { exact: true });
    const host = dialog.getByLabel("Host", { exact: true });
    assert.equal(descriptorResponse.status(), 200);
    assert.equal(await provider.locator('option[value="claude-code"]').isDisabled(), true);
    assert.deepEqual(await host.locator("option").evaluateAll((options) => options.map((option) => option.value)), [hosts.codex]);
    await provider.selectOption("agy");
    assert.deepEqual(await host.locator("option").evaluateAll((options) => options.map((option) => option.value)), [hosts.agy]);
    await host.locator(`option[value="${hosts.agy}"]`).waitFor({ state: "attached" });
    assert.equal(await dialog.getByRole("button", { name: "Create session" }).isEnabled(), true);
    assert.equal(await dialog.getByLabel("Model", { exact: true }).isDisabled(), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();

    // The restored tab keeps the same selection; close it so the rail click
    // below exercises a fresh session open and its Host-scoped provider read.
    if (width === 390) {
      await page.locator(".workspace-tabs__trigger").click();
      await page.locator(".workspace-tab-menu__close").first().click();
    } else {
      await page.locator(".workspace-tab.is-active .workspace-tab__close").click();
    }
    await page.locator(".workbench-empty .workbench-guide").waitFor();
    if (width === 390) {
      await page.locator(".workspace-header__rail").click();
    }
    await page
      .locator("aside.rail:visible")
      .getByRole("tab", { name: "Sessions" })
      .click();
    const conversation = page.locator(
      '.rail-list:visible button.session-row[title="Resource baseline conversation"]',
    ).first();
    const [scoped] = await Promise.all([
      page.waitForResponse((response) => {
        const requestUrl = new URL(response.url());
        return requestUrl.pathname === "/api/providers" && requestUrl.searchParams.get("hostId") === hosts.codex;
      }),
      conversation.click(),
    ]);
    assert.equal(scoped.status(), 200);
    const { providers } = await scoped.json();
    assert.equal(providers.length, 3);
    assert.ok(providers.every((descriptor) => descriptor.hostId === hosts.codex));
    const codexCapability = providers.find((descriptor) => descriptor.provider === "codex");
    assert.equal(codexCapability?.runtimeStatus, "online");
    assert.equal(codexCapability?.version, "0.172.0");
    if (width !== 390) {
      const artifactsToggle = page.getByRole("button", { name: "Show Changes", exact: true });
      await artifactsToggle.waitFor();
      assert.equal(await page.locator("aside.artifact-panel").count(), 0);
      await artifactsToggle.click();
      const inspector = page.locator("aside.artifact-panel");
      await inspector.waitFor();
      const inspectorBox = await inspector.boundingBox();
      assert.ok(inspectorBox && inspectorBox.width <= 340);
      await snapshot(page, "inspector-1440");
      await page.getByRole("button", { name: "Close artifacts", exact: true }).click();
      await inspector.waitFor({ state: "detached" });
    }
    assert.equal(await page.locator(".composer-capability .composer-capability-chip").count(), 0);
    assert.equal(await page.locator(".composer-capability-warning").count(), 0);
    const input = page.getByRole("textbox", { name: "Message", exact: true });
    await input.fill("/model");
    await page.getByRole("button", { name: "Send message (Ctrl+Enter)", exact: true }).click();
    await page.getByText("Native slash commands are not available in this composer.").waitFor();
    assert.equal(messagePosts, 0);
    assert.equal(await input.inputValue(), "/model");
    await input.fill("Review @example");
    assert.equal(await page.locator(".composer-error").count(), 0);
    assert.equal(await page.locator(".composer-capability-warning").count(), 0);
    await page.getByRole("button", { name: /example\.ts/ }).click();
    assert.equal(await input.inputValue(), "Review @src/example.ts ");

    // The local draft must survive a reload, including on the mobile drawer.
    await page.reload();
    if (width === 390) {
      await page.locator(".workspace-header__rail").click();
    }
    await page
      .locator("aside.rail:visible")
      .getByRole("tab", { name: "Sessions" })
      .click();
    await page.locator(
      '.rail-list:visible button.session-row[title="Resource baseline conversation"]',
    ).click();
    await page.waitForFunction(
      () => document.querySelector('[aria-label="Message"]')?.value === "Review @src/example.ts ",
    );
    if (width === 390) {
      const permissionChip = page.locator(".composer-chip--permission");
      await permissionChip.waitFor();
      assert.equal(await permissionChip.isVisible(), true, "phone permission entry is reachable");
      const permissionBox = await permissionChip.boundingBox();
      assert.ok(permissionBox, "phone permission chip must render");
      assert.ok(
        permissionBox.x >= 0 && permissionBox.x + permissionBox.width <= 390,
        "phone permission chip must fit the viewport",
      );
      await permissionChip.click();
      const permissionMenu = page.locator(".composer-menu--permission");
      await permissionMenu.waitFor();
      assert.equal(await permissionMenu.locator("button").count(), 4);
      const permissionMenuBox = await permissionMenu.boundingBox();
      assert.ok(permissionMenuBox, "phone permission menu must render");
      assert.ok(
        permissionMenuBox.x >= 0 && permissionMenuBox.x + permissionMenuBox.width <= 390,
        "phone permission menu must fit the viewport",
      );
      await page.keyboard.press("Escape");
      await permissionMenu.waitFor({ state: "detached" });
      const modelChip = page.locator(".composer-chip--model");
      await modelChip.click();
      const modelMenu = page.locator(".composer-menu--model");
      await modelMenu.waitFor();
      const menuBox = await modelMenu.boundingBox();
      assert.ok(menuBox, "composer menu must render");
      assert.ok(menuBox.x >= 0, "composer menu must not cross the left edge");
      assert.ok(
        menuBox.x + menuBox.width <= 390,
        "composer menu must not cross the right edge",
      );
      await page.keyboard.press("Escape");
      await modelMenu.waitFor({ state: "detached" });
    }

    const approvalRows = page.locator(".transcript-body .approval-row");
    fixture.send({ type: "approval-fixture", action: "publish", id: width, reason: "Fixture approval to expire" });
    const expiredRow = approvalRows.filter({ hasText: "Fixture approval to expire" });
    await expiredRow.waitFor();
    fixture.send({ type: "approval-fixture", action: "resolve", id: width });
    await expiredRow.waitFor({ state: "detached" });

    // Live projection can replace the approval row faster than Playwright's
    // actionability loop. Observe the DOM and click the real Deny button as
    // soon as it appears, exactly once.
    const decisionResponse = page.waitForResponse(
      (response) => /\/sessions\/[^/]+\/approvals\/[^/]+$/.test(new URL(response.url()).pathname),
    );
    await page.evaluate(() => {
      window.__denyClicked = false;
      window.__denySeen = false;
      const observer = new MutationObserver(() => {
        if (window.__denyClicked) return;
        const row = [...document.querySelectorAll(".transcript-body .approval-row")].find(
          (element) => element.textContent?.includes("Fixture approval to deny"),
        );
        const deny = row
          ? [...row.querySelectorAll("button")].find((button) =>
              button.textContent?.trim() === "Deny",
            )
          : null;
        if (!deny) return;
        window.__denySeen = true;
        window.__denyClicked = true;
        deny.click();
      });
      observer.observe(document.body, { childList: true, subtree: true });
      window.__denyObserver = observer;
    });
    fixture.send({ type: "approval-fixture", action: "publish", id: width, reason: "Fixture approval to deny" });
    const [decision] = await Promise.all([
      decisionResponse,
      page.waitForFunction(() => window.__denyClicked === true),
    ]);
    assert.equal(await page.evaluate(() => window.__denySeen), true);
    await page.evaluate(() => window.__denyObserver?.disconnect());
    assert.ok(decision.ok());
    await approvalRows.filter({ hasText: "Fixture approval to deny" }).waitFor({ state: "detached" });

    if (width === 390) {
      await page.keyboard.press("Control+K");
    }
    const rail = width === 390
      ? page.locator("aside.rail--drawer")
      : page.locator("aside.rail").first();
    await rail.waitFor();
    await snapshot(page, `rail-${width}`);
    // Keep every rail query scoped to the Codex fixture. A fresh all-host
    // index waits on the fixture's live AGY connector and would wedge.
    await rail.getByLabel("Host", { exact: true }).selectOption(hosts.codex);
    const search = rail.getByRole("searchbox", { name: "Search sessions" });
    const filtersToggle = rail.getByRole("button", { name: "Session filters", exact: true });
    await filtersToggle.waitFor();
    const providerFilter = rail.getByLabel("Provider filter", { exact: true });
    const statusFilter = rail.getByLabel("Status filter", { exact: true });
    const projectFilter = rail.getByLabel("Project filter", { exact: true });
    assert.equal(await filtersToggle.getAttribute("aria-expanded"), "false");
    assert.equal(await filtersToggle.getAttribute("aria-controls"), "rail-session-filters");
    assert.equal(await providerFilter.isVisible(), false);
    assert.equal(await statusFilter.isVisible(), false);
    assert.equal(await projectFilter.isVisible(), false);
    await filtersToggle.click();
    assert.equal(await filtersToggle.getAttribute("aria-expanded"), "true");
    assert.equal(await providerFilter.isVisible(), true);
    assert.equal(await statusFilter.isVisible(), true);
    assert.equal(await projectFilter.isVisible(), true);
    assert.equal(await projectFilter.locator("option").first().textContent(), "All projects");
    await page.keyboard.press("Control+K");
    assert.equal(await search.evaluate((element) => document.activeElement === element), true);

    const [providerResponse] = await Promise.all([
      page.waitForResponse((response) => {
        const requestUrl = new URL(response.url());
        return (
          requestUrl.pathname === "/api/sessions" &&
          requestUrl.searchParams.get("provider") === "codex" &&
          requestUrl.searchParams.get("archived") === "0"
        );
      }),
      providerFilter.selectOption("codex"),
    ]);
    assert.equal(providerResponse.status(), 200);

    const [statusResponse] = await Promise.all([
      page.waitForResponse((response) => {
        const requestUrl = new URL(response.url());
        return (
          requestUrl.pathname === "/api/sessions" &&
          requestUrl.searchParams.get("provider") === "codex" &&
          requestUrl.searchParams.get("status") === "idle" &&
          requestUrl.searchParams.get("archived") === "0"
        );
      }),
      statusFilter.selectOption("idle"),
    ]);
    assert.equal(statusResponse.status(), 200);

    await providerFilter.focus();
    await page.keyboard.press("Escape");
    assert.equal(await filtersToggle.getAttribute("aria-expanded"), "false");
    assert.equal(await providerFilter.isVisible(), false);

    await page.waitForTimeout(1_000);
    await search.fill("Resource baseline");
    const [searchResponse] = await Promise.all([
      page.waitForResponse((response) => {
        const requestUrl = new URL(response.url());
        return (
          requestUrl.pathname === "/api/sessions" &&
          requestUrl.searchParams.get("q") === "Resource baseline" &&
          requestUrl.searchParams.get("archived") === "0"
        );
      }, { timeout: 30_000 }),
      page.waitForTimeout(300),
    ]);
    assert.equal(searchResponse.status(), 200);
    // A search-expanded project may toggle locally, but never rewrites the
    // persistent collapsed set.
    const projectHead = rail.locator("button.project-head").first();
    await projectHead.waitFor();
    assert.equal(await projectHead.getAttribute("aria-expanded"), "true");
    const collapsedKey = "codex.rail.collapsedProjects";
    const persistedCollapsed = await page.evaluate(
      (key) => window.localStorage.getItem(key),
      collapsedKey,
    );
    await projectHead.click();
    assert.equal(await projectHead.getAttribute("aria-expanded"), "false");
    assert.equal(
      await page.evaluate((key) => window.localStorage.getItem(key), collapsedKey),
      persistedCollapsed,
    );
    await projectHead.click();
    assert.equal(await projectHead.getAttribute("aria-expanded"), "true");

    const firstResult = rail.locator(".rail-list button.session-row").first();
    await firstResult.waitFor();
    await search.press("ArrowDown");
    assert.equal(await firstResult.evaluate((element) => document.activeElement === element), true);
    await search.focus();
    await search.press("Enter");
    if (width === 390) {
      await rail.waitFor({ state: "hidden" });
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
    console.log(`Provider UI passed at ${width}px.`);
  } finally {
    await context.close();
  }
}

async function verifyTabletTouch(browser, url, storageState) {
  const context = await browser.newContext({
    storageState,
    viewport: { width: 820, height: 1000 },
    hasTouch: true,
  });
  try {
    await mockOnboardingProject(context);
    const page = await context.newPage();
    page.setDefaultTimeout(12_000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(url);
    const start = page.locator(".workbench-empty .workbench-guide");
    await start.waitFor();
    assert.equal(await start.locator(".workbench-guide__step").count(), 3);
    assert.equal(await start.locator(".button--accent").count(), 1);
    assert.equal(
      await start.getByRole("button", { name: "New session", exact: true }).count(),
      1,
    );
    assert.equal(
      await start.getByRole("button", { name: "Add Host", exact: true }).count(),
      1,
      "the touch guide exposes Host recovery",
    );
    assert.equal(
      await page.evaluate(() => window.matchMedia("(pointer: coarse)").matches),
      true,
    );
    await page.keyboard.press("Control+K");
    const rail = page.locator("aside.rail--drawer");
    await rail.waitFor();
    await snapshot(page, "rail-820-touch");
    const closeDrawer = rail.getByRole("button", { name: "Close sessions", exact: true });
    const closeBox = await closeDrawer.boundingBox();
    assert.ok(closeBox && closeBox.width >= 44 && closeBox.height >= 44);
    const drawerTitle = await rail.locator(".rail-title").boundingBox();
    assert.ok(drawerTitle && drawerTitle.width >= 96, "tablet drawer title keeps 96px");
    const projectActions = rail.getByRole("button", { name: /More project actions/ });
    await projectActions.click();
    const projectActionMenu = page.locator("#rail-project-actions-menu");
    await projectActionMenu.waitFor();
    assert.equal(
      await projectActionMenu.locator("button").count(),
      1,
      "the drawer overflow keeps the Archived action",
    );
    assert.deepEqual(
      await projectActionMenu.locator("button").evaluateAll((buttons) =>
        buttons.map((button) => button.textContent?.trim()),
      ),
      ["Show archived sessions"],
    );
    assert.equal(
      await page
        .locator(".workspace-header")
        .getByRole("button", { name: "Approval inbox", exact: true })
        .count(),
      1,
      "the Workspace header owns the Approval inbox entry",
    );
    const projectActionBox = await projectActionMenu.boundingBox();
    assert.ok(projectActionBox, "drawer overflow menu must render");
    assert.ok(
      projectActionBox.x >= 0 && projectActionBox.x + projectActionBox.width <= 820,
      "drawer overflow menu must fit the viewport",
    );
    await projectActions.click();
    await projectActionMenu.waitFor({ state: "detached" });
    await rail.getByRole("tab", { name: "Sessions" }).click();
    const row = rail
      .locator(".session-row-wrap")
      .filter({ has: page.getByRole("button", { name: /Resource baseline conversation/ }) })
      .first();
    const archive = row.getByRole("button", { name: /^Archive / });
    await archive.waitFor();
    const style = await archive.evaluate((element) => ({
      opacity: getComputedStyle(element).opacity,
      pointerEvents: getComputedStyle(element).pointerEvents,
    }));
    assert.deepEqual(style, { opacity: "1", pointerEvents: "auto" });
    const archiveBox = await archive.boundingBox();
    const timeBox = await row.locator(".session-time").boundingBox();
    assert.ok(archiveBox && timeBox);
    assert.ok(archiveBox.x >= timeBox.x + timeBox.width - 1);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
    console.log("Provider UI tablet touch passed at 820px.");
  } finally {
    await context.close();
  }
}

async function verifyEmptyWorkspace(browser, url, storageState) {
  const context = await browser.newContext({
    storageState,
    viewport: { width: 1024, height: 900 },
  });
  try {
    await mockOnboardingProject(context);
    const emptySessions = async (route) => {
      const request = route.request();
      const pathname = new URL(request.url()).pathname;
      if (request.method() !== "GET" || pathname !== "/api/sessions") {
        await route.continue();
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ sessions: [], nextCursor: null, warnings: [] }),
      });
    };

    const sessionsOnly = await context.newPage();
    sessionsOnly.setDefaultTimeout(12_000);
    const sessionsErrors = [];
    sessionsOnly.on("pageerror", (error) => sessionsErrors.push(error.message));
    await sessionsOnly.route("**/api/sessions**", emptySessions);
    await sessionsOnly.goto(url);
    const noSessions = sessionsOnly.locator(".workbench-empty .workbench-guide");
    await noSessions.waitFor();
    assert.equal(
      await noSessions.getByRole("heading", { level: 1 }).innerText(),
      "Start a workspace",
    );
    assert.match(await noSessions.locator(".workbench-guide__head").innerText(), /All hosts/);
    assert.equal(await noSessions.locator(".workbench-guide__step").count(), 3);
    assert.equal(await noSessions.locator(".button--accent").count(), 1);
    assert.equal(
      await noSessions.getByRole("button", { name: "New session", exact: true }).count(),
      1,
    );
    assert.equal(
      await noSessions.getByRole("button", { name: "Add Host", exact: true }).count(),
      1,
      "the empty guide offers Host recovery",
    );
    assert.match(
      await noSessions.locator(".workbench-guide__step").nth(1).innerText(),
      /0 sessions indexed/,
    );
    assert.equal(await sessionsOnly.locator(".workspace-tab").count(), 0);
    assert.equal(await sessionsOnly.locator(".recent-sessions").count(), 0);
    assert.equal(await sessionsOnly.locator(".composer-zone").count(), 0);
    await snapshot(sessionsOnly, "empty-sessions-1024");
    assert.equal(
      await sessionsOnly.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
    );
    await sessionsOnly.getByLabel("Search sessions").fill("missing");
    await noSessions.waitFor();
    assert.equal(
      await sessionsOnly.locator(".rail-list .session-row").count(),
      0,
      "the empty search still filters the rail",
    );
    assert.equal(
      await sessionsOnly.getByLabel("Search sessions").inputValue(),
      "missing",
    );
    assert.equal(await sessionsOnly.locator(".workspace-tab").count(), 0);
    await snapshot(sessionsOnly, "empty-search-1024");
    assert.deepEqual(sessionsErrors, []);

    const noHosts = await context.newPage();
    noHosts.setDefaultTimeout(12_000);
    const hostErrors = [];
    noHosts.on("pageerror", (error) => hostErrors.push(error.message));
    await noHosts.route("**/api/sessions**", emptySessions);
    await noHosts.route("**/api/hosts**", async (route) => {
      const request = route.request();
      const pathname = new URL(request.url()).pathname;
      if (request.method() !== "GET" || pathname !== "/api/hosts") {
        await route.continue();
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ hosts: [] }),
      });
    });
    await noHosts.goto(url);
    const noHostState = noHosts.locator(".workbench-empty .workbench-start");
    await noHostState.waitFor();
    assert.equal(
      await noHostState.getByRole("heading", { level: 1 }).innerText(),
      "No hosts configured",
    );
    assert.match(await noHostState.locator(".workbench-start__scope").innerText(), /No host/);
    assert.equal(await noHostState.locator(".button--accent").count(), 1);
    assert.equal(
      await noHostState.getByRole("button", { name: "Set up this computer", exact: true }).count(),
      1,
    );
    assert.equal(
      await noHostState.getByRole("button", { name: "Add host", exact: true }).count(),
      0,
    );
    assert.equal(await noHosts.locator(".composer-zone").count(), 0);
    await snapshot(noHosts, "empty-hosts-1024");
    assert.equal(
      await noHosts.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
    );
    assert.deepEqual(hostErrors, []);

    const sessionsFailure = await context.newPage();
    sessionsFailure.setDefaultTimeout(12_000);
    await sessionsFailure.route("**/api/sessions**", async (route) => {
      const request = route.request();
      if (request.method() === "GET" && new URL(request.url()).pathname === "/api/sessions") {
        await route.abort("failed");
        return;
      }
      await route.continue();
    });
    await sessionsFailure.goto(url);
    const unavailableSessions = sessionsFailure.locator(".workbench-empty .workbench-guide");
    await unavailableSessions
      .getByRole("heading", { level: 1, name: "Start a workspace", exact: true })
      .waitFor();
    assert.equal(await sessionsFailure.locator(".composer-zone").count(), 0);
    assert.equal(await sessionsFailure.locator(".workspace-tab").count(), 0);
    assert.equal(await sessionsFailure.locator(".rail-list .session-row").count(), 0);
    const railWarning = sessionsFailure.locator(".rail-list .rail-loading");
    await railWarning.waitFor();
    assert.match(await railWarning.innerText(), /Sessions could not be refreshed\./);
    assert.equal(
      await railWarning.getByRole("button", { name: "Retry", exact: true }).count(),
      1,
    );

    const hostsFailure = await context.newPage();
    hostsFailure.setDefaultTimeout(12_000);
    await hostsFailure.route("**/api/hosts**", async (route) => {
      const request = route.request();
      if (request.method() === "GET" && new URL(request.url()).pathname === "/api/hosts") {
        await route.abort("failed");
        return;
      }
      await route.continue();
    });
    await hostsFailure.goto(url);
    const unavailableHosts = hostsFailure.locator(".workbench-empty .workbench-start");
    await unavailableHosts
      .getByRole("heading", { level: 1, name: "Hosts unavailable", exact: true })
      .waitFor();
    assert.equal(
      await unavailableHosts.getByRole("heading", { level: 1 }).innerText(),
      "Hosts unavailable",
    );
    assert.equal(
      await unavailableHosts.getByRole("button", { name: "Retry", exact: true }).count(),
      1,
    );

    const mobile = await browser.newContext({
      storageState,
      viewport: { width: 390, height: 844 },
    });
    try {
      await mockOnboardingProject(mobile);
      const mobilePage = await mobile.newPage();
      mobilePage.setDefaultTimeout(12_000);
      const mobileErrors = [];
      mobilePage.on("pageerror", (error) => mobileErrors.push(error.message));
      await mobilePage.route("**/api/sessions**", emptySessions);
      await mobilePage.goto(url);
      const mobileStart = mobilePage.locator(".workbench-empty .workbench-guide");
      await mobileStart.waitFor();
      assert.equal(await mobileStart.locator(".workbench-guide__step").count(), 3);
      assert.equal(await mobileStart.locator(".button--accent").count(), 1);
      assert.equal(await mobilePage.locator(".recent-sessions").count(), 0);
      assert.equal(await mobilePage.locator(".composer-zone").count(), 0);
      assert.equal(
        await mobilePage.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true,
      );
      await snapshot(mobilePage, "empty-sessions-390");
      await mobilePage.locator(".workspace-header__rail").click();
      const drawer = mobilePage.locator("aside.rail--drawer");
      await drawer.waitFor();
      await drawer.getByRole("tab", { name: "Sessions" }).click();
      const drawerSearch = drawer.getByLabel("Search sessions");
      await drawerSearch.fill("missing");
      await drawer.getByText("No matching sessions").waitFor();
      const drawerClear = drawer
        .locator(".rail-list .empty-state")
        .getByRole("button", { name: "Clear search", exact: true });
      await drawerClear.waitFor();
      await snapshot(mobilePage, "empty-search-390-drawer");
      await drawerClear.click();
      assert.equal(await drawerSearch.inputValue(), "");
      await drawer.getByText("No sessions").waitFor();
      assert.deepEqual(mobileErrors, []);
    } finally {
      await mobile.close();
    }
    console.log("Provider UI empty workspace passed.");
  } finally {
    await context.close();
  }
}

async function verifySearchState(browser, url, storageState) {
  const context = await browser.newContext({
    storageState,
    viewport: { width: 1024, height: 900 },
  });
  try {
    await mockOnboardingProject(context);
    const page = await context.newPage();
    page.setDefaultTimeout(12_000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(url);
    const start = page.locator(".workbench-empty .workbench-guide");
    await start.waitFor();
    await page
      .getByRole("heading", { level: 1, name: "Start a workspace", exact: true })
      .waitFor();
    assert.equal(await page.locator(".workspace-tab").count(), 0);
    assert.equal(await page.locator(".composer-zone").count(), 0);
    await page
      .locator("aside.rail:visible")
      .getByRole("tab", { name: "Sessions" })
      .click();
    await page.locator(".rail-list .session-row").first().waitFor();
    const indexedSessions = await page.locator(".rail-list .session-row").count();
    assert.ok(indexedSessions > 0, "the search state starts with indexed sessions");

    const search = page.getByLabel("Search sessions");
    const [resourceSearch] = await Promise.all([
      page.waitForResponse((response) => {
        const requestUrl = new URL(response.url());
        return (
          requestUrl.pathname === "/api/sessions" &&
          requestUrl.searchParams.get("q") === "Resource"
        );
      }, { timeout: 30_000 }),
      search.fill("Resource"),
    ]);
    assert.equal(resourceSearch.status(), 200);
    await page.locator(".rail-list .session-row").first().waitFor();
    await page
      .getByRole("heading", { level: 1, name: "Start a workspace", exact: true })
      .waitFor();
    assert.ok(
      (await page.locator(".rail-list .session-row").count()) > 0,
      "a matching query keeps session rows",
    );
    assert.equal(await page.locator(".workspace-tab").count(), 0);

    const [missingSearch] = await Promise.all([
      page.waitForResponse((response) => {
        const requestUrl = new URL(response.url());
        return (
          requestUrl.pathname === "/api/sessions" &&
          requestUrl.searchParams.get("q") === "missing"
        );
      }, { timeout: 30_000 }),
      search.fill("missing"),
    ]);
    assert.equal(missingSearch.status(), 200);
    await page
      .getByRole("heading", { level: 1, name: "Start a workspace", exact: true })
      .waitFor();
    await page.waitForFunction(
      () => document.querySelectorAll(".rail-list .session-row").length === 0,
    );
    assert.equal(
      await page.locator(".rail-list .session-row").count(),
      0,
      "a missing query clears session rows",
    );
    assert.equal(await page.locator(".workspace-tab").count(), 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
    console.log("Provider UI search-state copy passed.");
  } finally {
    await context.close();
  }
}

async function verifyPartialIndexWarning(browser, url, storageState, hosts) {
  const context = await browser.newContext({
    storageState,
    viewport: { width: 1024, height: 900 },
  });
  try {
    await mockOnboardingProject(context);
    const page = await context.newPage();
    page.setDefaultTimeout(12_000);
    const errors = [];
    let sessionRequests = 0;
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("**/api/sessions**", async (route) => {
      const request = route.request();
      const pathname = new URL(request.url()).pathname;
      if (request.method() !== "GET" || pathname !== "/api/sessions") {
        await route.continue();
        return;
      }
      sessionRequests++;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          sessions: [],
          nextCursor: null,
          warnings: [{ hostId: hosts.codex, provider: "codex", message: "fixture host timed out" }],
        }),
      });
    });
    await page.goto(url);

    const desktopWarning = page.locator(".rail:not(.rail--drawer) .rail-loading");
    await desktopWarning.waitFor();
    assert.equal(
      await page.locator(".workbench-index-warning").evaluate(
        (element) => getComputedStyle(element).display,
      ),
      "none",
    );

    await page.setViewportSize({ width: 390, height: 844 });
    const compactWarning = page.locator(".workbench-index-warning");
    await compactWarning.waitFor();
    assert.match(await compactWarning.innerText(), /Some sessions could not be loaded/);
    assert.equal(await compactWarning.getByRole("button", { name: "Retry", exact: true }).count(), 1);
    const [retryResponse] = await Promise.all([
      page.waitForResponse(
        (request) =>
          request.request().method() === "GET" &&
          new URL(request.url()).pathname === "/api/sessions",
      ),
      compactWarning.getByRole("button", { name: "Retry", exact: true }).click(),
    ]);
    assert.ok(retryResponse.ok());
    assert.ok(sessionRequests >= 2);

    await page.locator(".workspace-header__rail").click();
    const drawer = page.locator("aside.rail--drawer");
    await drawer.waitFor();
    const drawerWarning = drawer.locator(".rail-loading");
    await drawerWarning.waitFor();
    assert.equal(await drawerWarning.getByRole("button", { name: "Retry", exact: true }).count(), 1);
    assert.deepEqual(errors, []);
    console.log("Provider UI partial-index warning passed.");
  } finally {
    await context.close();
  }
}

async function verifyLocalCliSummary(browser, url, storageState, localHostId) {
  const context = await browser.newContext({
    storageState,
    viewport: { width: 1440, height: 900 },
  });
  try {
    await mockOnboardingProject(context);
    const page = await context.newPage();
    page.setDefaultTimeout(12_000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));

    await page.goto(url);
    await page.locator('.rail-hostbar button[aria-label="Settings"]').click();
    const settings = page.getByRole("dialog", { name: "Settings" });
    await settings.waitFor();
    const providerAuth = settings.locator('[data-settings-section="provider-auth"]');
    await providerAuth.waitFor();
    const localGroup = providerAuth
      .locator(".provider-auth-group")
      .filter({ hasText: "Local fixture" });
    await localGroup.waitFor();
    const rows = localGroup.locator(".provider-auth-row");

    const [refreshResponse] = await Promise.all([
      page.waitForResponse((response) =>
        new URL(response.url()).pathname === "/api/hosts/provider-auth/refresh",
      ),
      localGroup
        .getByRole("button", {
          name: "Refresh CLI status for Local fixture",
          exact: true,
        })
        .click(),
    ]);
    const refreshBody = await refreshResponse.json();
    assert.equal(refreshBody.results.length, 3, JSON.stringify(refreshBody));
    assert.equal(refreshBody.requested, 3);
    assert.equal(
      refreshBody.results.every((entry) => entry.status === "refreshed"),
      true,
      JSON.stringify(refreshBody),
    );
    await rows.first().waitFor();
    assert.equal(await rows.count(), 3);

    const codex = localGroup.locator('[data-provider-auth="codex"]');
    const claude = localGroup.locator('[data-provider-auth="claude-code"]');
    const agy = localGroup.locator('[data-provider-auth="agy"]');
    assert.match(await codex.locator(".provider-auth-badge").innerText(), /CLI missing/);
    assert.match(await claude.locator(".provider-auth-badge").innerText(), /CLI missing/);
    assert.match(await agy.locator(".provider-auth-badge").innerText(), /not configured/);
    assert.doesNotMatch(await localGroup.innerText(), /sk-live|stderr|API key/i);
    await snapshot(page, "provider-auth-1440");

    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
      "390px provider CLI block must not overflow horizontally",
    );
    await snapshot(page, "provider-auth-390");
    assert.deepEqual(errors, []);
    console.log("Provider UI CLI auth summary passed.");
  } finally {
    await context.close();
  }
}

try {
  const hubPort = await freePort();
  const url = `http://127.0.0.1:${hubPort}`;
  const fixturePort = await freePort();
  const fixture = start("scripts/fixtures/resource-baseline-app-server.mjs", {
    RESOURCE_BASELINE_FIXTURE_PORT: String(fixturePort),
    RESOURCE_BASELINE_CODEX_HOME: temp,
  }, true);
  const username = "provider-smoke";
  const password = randomBytes(24).toString("hex");
  const hub = start("server/dist/index.js", {
    HOST: "127.0.0.1",
    PORT: String(hubPort),
    CODEX_HUB_DATA: temp,
    CODEX_HUB_ADMIN_USER: username,
    CODEX_HUB_ADMIN_PASSWORD: password,
    CODEX_HUB_SECRET: randomBytes(32).toString("hex"),
  });
  await Promise.all([
    ready(`${url}/api/health`, hub),
    ready(`http://127.0.0.1:${fixturePort}/readyz`, fixture),
  ]);
  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || "msedge" });
  const setup = await browser.newContext();
  const post = async (pathname, data, headers) => {
    const response = await setup.request.post(`${url}${pathname}`, { data, headers });
    assert.ok(response.ok(), `${pathname}: ${response.status()}`);
    return response.json();
  };
  await post("/api/auth/login", { username, password });
  const wsUrl = `ws://127.0.0.1:${fixturePort}`;
  const { host: codex } = await post("/api/hosts", { name: "Codex fixture", kind: "ws", wsUrl });
  await post("/api/hosts", { name: "Disabled fixture", kind: "ws", wsUrl, enabled: false });
  const { token } = await post("/api/agents", { name: "AGY fixture connector" });
  const headers = { Authorization: `Bearer ${token}` };
  await post("/api/agent/poll", {}, headers);
  await post("/api/agent/events", {
    frames: [{
      t: "hello",
      hosts: [{ alias: "agy-ui-fixture", label: "AGY fixture", providers: ["agy"], state: "online" }],
    }],
  }, headers);
  const response = await setup.request.get(`${url}/api/hosts`);
  assert.ok(response.ok());
  const hostFixtures = (await response.json()).hosts;
  const disabledFixture = hostFixtures.find((host) => host.name === "Disabled fixture");
  assert.equal(disabledFixture?.status, "disabled");
  const agy = hostFixtures.find((host) => host.kind === "agent");
  assert.ok(agy);
  const storageState = await setup.storageState();
  storageState.origins = [
    ...storageState.origins.filter((entry) => entry.origin !== url),
    {
      origin: url,
      localStorage: [{ name: "codex.prefs.locale", value: "en-US" }],
    },
  ];
  const stop = new AbortController();
  const poll = (async () => {
    while (!stop.signal.aborted) {
      const { frames } = await post("/api/agent/poll", {}, headers);
      const results = frames.filter((frame) => frame.t === "agy").map((frame) => ({
        t: "agyResult",
        id: frame.id,
        hostId: frame.hostId,
        result: { conversations: [] },
      }));
      if (results.length) await post("/api/agent/events", { frames: results }, headers);
      await delay(100);
    }
  })();
  agentPoll = { stop, poll };
  await verifyPage(browser, url, storageState, { codex: codex.id, agy: agy.id }, 1440, fixture);
  await verifyPage(browser, url, storageState, { codex: codex.id, agy: agy.id }, 390, fixture);
  await verifyTabletTouch(browser, url, storageState);
  await verifyEmptyWorkspace(browser, url, storageState);
  await verifySearchState(browser, url, storageState);
  await verifyPartialIndexWarning(browser, url, storageState, { codex: codex.id, agy: agy.id });
  const { host: localFixture } = await post("/api/hosts", {
    name: "Local fixture",
    kind: "local",
    codexBin: "/fixture/codex",
    claudeBin: "/fixture/claude",
  });
  await verifyLocalCliSummary(browser, url, storageState, localFixture.id);
} finally {
  agentPoll?.stop.abort();
  try {
    await agentPoll?.poll;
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
    assert.match(path.basename(target), /^agent-workspace-provider-ui-/);
    await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
