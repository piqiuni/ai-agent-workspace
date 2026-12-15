import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

const tempBase = await realpath(tmpdir());
const temp = await mkdtemp(path.join(tempBase, "aiaw-delegation-inbox-"));
const snapshotDir = process.env.SMOKE_SNAPSHOT_DIR;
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

function start(env) {
  const child = spawn(process.execPath, ["server/dist/index.js"], {
    cwd: process.cwd(),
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

function inputReuseEntryId(text) {
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    first ^= code;
    first = Math.imul(first, 0x01000193);
    second ^= code + index;
    second = Math.imul(second, 0x85ebca6b);
  }
  return `ir-${(first >>> 0).toString(16).padStart(8, "0")}-${(second >>> 0)
    .toString(16)
    .padStart(8, "0")}`;
}

function git(cwd, args) {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

async function openInbox(page) {
  await page
    .locator(
      '.activity-bar button[aria-label^="Approval inbox"]:visible, .mobile-tab-bar button[aria-label^="Approval inbox"]:visible',
    )
    .first()
    .click();
}

async function verifyViewport(browser, url, storageState, width, seed) {
  const context = await browser.newContext({
    storageState,
    viewport: { width, height: width === 390 ? 844 : 1000 },
  });
  try {
    await context.addInitScript(() => {
      localStorage.setItem("codex.prefs.locale", "en-US");
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    const errors = [];
    const delegationPosts = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("request", (request) => {
      const pathname = new URL(request.url()).pathname;
      if (request.method() === "POST" && pathname.startsWith("/api/delegations")) {
        delegationPosts.push(pathname);
      }
    });

    await page.goto(url);
    await openInbox(page);
    const inbox = page.getByRole("dialog", { name: "Approval inbox" });
    await inbox.waitFor();
    const delegationSection = inbox
      .locator(".approval-inbox-section")
      .filter({ hasText: "Delegation results" });
    await delegationSection.waitFor();

    if (seed) {
      await delegationSection
        .getByText("No failed or reviewable delegation results", { exact: true })
        .waitFor();
      await inbox.getByRole("button", { name: "Close approval inbox" }).click();
      await inbox.waitFor({ state: "detached" });
      await seed();
      await page.reload();
      await openInbox(page);
      await inbox.waitFor();
    }

    const rows = delegationSection.locator(".approval-inbox-row");
    await rows.first().waitFor();
    assert.equal(await rows.count(), 2);
    assert.match(await rows.nth(0).innerText(), /Failed/);
    assert.match(await rows.nth(1).innerText(), /Diff/);
    assert.equal(await inbox.getByText(/Queued|Running|Canceled/).count(), 0);

    await rows.nth(0).getByRole("button", { name: /^Review delegation/ }).click();
    await inbox.waitFor({ state: "detached" });
    const review = page.getByRole("dialog", { name: "Delegation review" });
    await review.waitFor();
    await review.getByText("failed", { exact: true }).first().waitFor();
    await review.getByRole("button", { name: "Close delegation review" }).click();
    await review.waitFor({ state: "detached" });

    await openInbox(page);
    await inbox.waitFor();
    const diffRow = delegationSection
      .locator(".approval-inbox-row")
      .filter({ hasText: "Diff" });
    await diffRow.getByRole("button", { name: /^Review delegation/ }).click();
    await review.waitFor();
    await review.getByText("Receipt", { exact: true }).waitFor();
    await review.getByText("Base branch", { exact: true }).waitFor();
    await review.getByRole("button", { name: "Close delegation review" }).click();

    assert.deepEqual(delegationPosts, []);
    const metrics = await page.evaluate(() => ({
      documentWidth: document.documentElement.scrollWidth,
      windowWidth: window.innerWidth,
    }));
    assert.ok(metrics.documentWidth <= metrics.windowWidth + 1, JSON.stringify(metrics));
    assert.deepEqual(errors, []);
    console.log(`Delegation inbox passed at ${width}px.`);
  } finally {
    await context.close();
  }
}

async function verifyPresetWorkflow(browser, url, storageState, width, locale, userId) {
  const savedTask = "Check release artifacts and tests";
  const savedInputId = inputReuseEntryId(savedTask);
  const savedInput = JSON.stringify({
    version: 1,
    userId,
    historyEnabled: true,
    entries: [{
      id: savedInputId,
      text: savedTask,
      title: "Release checklist",
      favorite: true,
      pinned: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      lastUsedAt: Date.now(),
    }],
  });
  const savedInputKey = `sovrel.input-reuse.v1.${encodeURIComponent(userId)}`;
  const context = await browser.newContext({
    storageState,
    viewport: { width, height: width === 390 ? 844 : 1000 },
  });
  try {
    await context.addInitScript(({ nextLocale, key, value }) => {
      if (!localStorage.getItem("codex.prefs.locale")) {
        localStorage.setItem("codex.prefs.locale", nextLocale);
      }
      if (!localStorage.getItem(key)) localStorage.setItem(key, value);
    }, { nextLocale: locale, key: savedInputKey, value: savedInput });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    const errors = [];
    const batchPosts = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("request", (request) => {
      const pathname = new URL(request.url()).pathname;
      if (request.method() === "POST" && pathname === "/api/delegations/batch") {
        batchPosts.push(pathname);
      }
    });
    await page.route("**/api/delegations/batch", async (route) => {
      await delay(800);
      await route.continue();
    });

    const openOrchestrate = async () => {
      await page
        .locator('[data-activity-id="orchestrate"]:visible, [data-mobile-tab="orchestrate"]:visible')
        .first()
        .click();
      await page.locator('[data-testid="delegation-presets"]').waitFor();
    };

    await page.goto(url);
    await openOrchestrate();
    await page.getByTestId("delegation-preset-new").click();
    const dialog = page.getByTestId("delegation-preset-dialog");
    await dialog.waitFor();
    await dialog.locator("#delegation-preset-title").fill("Release gate");
    await page.waitForFunction(() => {
      const select = document.querySelector('[data-preset-host="step-1"]');
      return select instanceof HTMLSelectElement && select.value;
    });
    await dialog.locator('[data-preset-provider="step-2"]').selectOption("claude-code");
    await dialog.locator('[data-preset-task="step-1"]').fill("Plan the release");
    const savedInputSelect = dialog.locator('[data-preset-saved-input="step-2"]');
    await savedInputSelect.waitFor();
    await savedInputSelect.selectOption(savedInputId);
    assert.equal(
      await dialog.locator('[data-preset-task="step-2"]').inputValue(),
      savedTask,
      "saved input fills the step task snapshot",
    );
    await page.getByTestId("delegation-preset-save").click();
    await dialog.waitFor({ state: "detached" });
    assert.equal(
      await page.getByTestId("delegation-preset-new").evaluate((element) =>
        document.activeElement === element),
      true,
      "saving a preset restores focus to its trigger",
    );
    const row = page.locator(".orchestrate-delegation-presets__row").filter({ hasText: "Release gate" });
    await row.waitFor();
    await snapshot(page, `delegation-presets-${locale}-${width}-panel`);

    await page.reload();
    await openOrchestrate();
    await row.waitFor();
    await row.locator('[data-preset-reuse]').click();
    const preview = page.getByTestId("delegation-preset-dialog");
    await preview.waitFor();
    assert.equal(await preview.getAttribute("data-mode"), "preview");
    await page.keyboard.press("Shift+Tab");
    assert.equal(
      await preview.evaluate((element) => element.contains(document.activeElement)),
      true,
      "preset dialog keeps Tab focus inside",
    );
    await snapshot(page, `delegation-presets-${locale}-${width}-preview`);

    if (width === 1440 && locale === "en-US") {
      await preview.getByRole("button", { name: "Cancel", exact: true }).click();
      await preview.waitFor({ state: "detached" });
      assert.equal(batchPosts.length, 0, "preview cancel must not create a batch");

      await row.locator('[data-preset-reuse]').click();
      await preview.waitFor();
      const source = preview.getByTestId("delegation-preset-source-agent");
      await page.waitForFunction(() => {
        const select = document.querySelector('[data-testid="delegation-preset-source-agent"]');
        return select instanceof HTMLSelectElement && select.options.length > 1;
      });
      const values = await source.locator("option").evaluateAll((options) =>
        options.map((option) => option.value).filter(Boolean));
      await source.selectOption(values[0]);
      const batchResponse = page.waitForResponse((response) => {
        const requestUrl = new URL(response.url());
        return requestUrl.pathname === "/api/delegations/batch" && response.request().method() === "POST";
      });
      await page.getByTestId("delegation-preset-create").click();
      assert.equal(
        await preview.getByTestId("delegation-preset-close").isDisabled(),
        true,
        "busy batch locks the close control",
      );
      assert.equal(
        await preview.getByTestId("delegation-preset-source-agent").isDisabled(),
        true,
        "busy batch locks the source Agent",
      );
      await page.keyboard.press("Escape");
      assert.equal(await preview.isVisible(), true, "busy batch ignores Escape");
      assert.equal((await batchResponse).status(), 201);
      const review = page.getByRole("dialog", { name: "Delegation review" });
      await review.waitFor();
      await snapshot(page, "delegation-presets-en-US-1440-review");
      await review.getByRole("button", { name: "Close delegation review" }).click();
      await review.waitFor({ state: "detached" });
      assert.deepEqual(batchPosts, ["/api/delegations/batch"]);

      await page.evaluate(() => localStorage.setItem("codex.prefs.locale", "zh-CN"));
      await page.reload();
      await openOrchestrate();
      await row.waitFor();
      await snapshot(page, "delegation-presets-zh-CN-1440-panel");
      await row.locator('[data-preset-edit]').click();
      await preview.waitFor();
      await snapshot(page, "delegation-presets-zh-CN-1440-editor");
      await page.keyboard.press("Escape");
      await preview.waitFor({ state: "detached" });
      await row.locator('[data-preset-reuse]').click();
      await preview.waitFor();
      await snapshot(page, "delegation-presets-zh-CN-1440-preview");
      await page.keyboard.press("Escape");
      await preview.waitFor({ state: "detached" });
      await row.locator('[data-preset-delete]').click();
      assert.equal(await page.locator(".orchestrate-delegation-presets__row").count(), 0);
      await page.reload();
      await openOrchestrate();
      assert.equal(await page.locator(".orchestrate-delegation-presets__row").count(), 0);
    } else {
      await page.keyboard.press("Escape");
      await preview.waitFor({ state: "detached" });
      await row.locator('[data-preset-edit]').click();
      await preview.waitFor();
      await snapshot(page, `delegation-presets-${locale}-${width}-editor`);
      await page.keyboard.press("Escape");
    }
    assert.deepEqual(errors, []);
    console.log(`Delegation presets passed at ${width}px (${locale}).`);
  } finally {
    await context.close();
  }
}

try {
  const repo = path.join(temp, "repo");
  await mkdir(path.join(temp, "hub"), { recursive: true });
  await mkdir(repo, { recursive: true });
  git(repo, ["init"]);
  git(repo, ["-c", "user.email=fixture@example.test", "-c", "user.name=Fixture", "commit", "--allow-empty", "-m", "base"]);
  await writeFile(path.join(repo, "README.md"), "fixture\n");
  git(repo, ["add", "README.md"]);
  git(repo, ["-c", "user.email=fixture@example.test", "-c", "user.name=Fixture", "commit", "-m", "readme"]);

  const hubPort = await freePort();
  const url = `http://127.0.0.1:${hubPort}`;
  const username = "delegation-inbox-smoke";
  const password = randomBytes(24).toString("hex");
  const hub = start({
    HOST: "127.0.0.1",
    PORT: String(hubPort),
    CODEX_HUB_DATA: path.join(temp, "hub"),
    CODEX_HUB_ADMIN_USER: username,
    CODEX_HUB_ADMIN_PASSWORD: password,
    CODEX_HUB_SECRET: randomBytes(32).toString("hex"),
  });
  await ready(`${url}/api/health`, hub);

  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || "msedge" });
  const setup = await browser.newContext();
  const post = async (pathname, data) => {
    const response = await setup.request.post(`${url}${pathname}`, { data });
    assert.ok(response.ok(), `${pathname}: ${response.status()} ${await response.text()}`);
    return response.json();
  };
  await setup.request.post(`${url}/api/auth/login`, { data: { username, password } });
  const { host } = await post("/api/hosts", { name: "Local inbox", kind: "local" });
  const { project } = await post("/api/projects", { name: "Inbox fixture" });
  const { workspace } = await post("/api/workspaces", {
    projectId: project.id,
    hostId: host.id,
    cwd: repo,
    branch: "master",
    kind: "checkout",
  });
  const verified = await post(`/api/workspaces/${workspace.id}/verify`, {});
  assert.equal(verified.verification.state, "verified");
  const agent = await post("/api/agents", { name: "Inbox planner" });
  const me = await setup.request.get(`${url}/api/me`);
  assert.ok(me.ok(), `me: ${me.status()}`);
  const userId = (await me.json()).user.id;

  const seed = async () => {
    const { delegation: diffDelegation } = await post("/api/delegations", {
      sourceAgentId: agent.agent.id,
      target: { providerId: "codex", hostId: host.id, workspaceId: workspace.id },
      permission: "workspace",
    });
    const executed = await post(`/api/delegations/${diffDelegation.id}/execute`, {
      executor: "fixture",
    });
    assert.equal(executed.execution.status, "completed_with_diff");

    const { delegation: failedDelegation } = await post("/api/delegations", {
      sourceAgentId: agent.agent.id,
      target: { providerId: "codex", hostId: host.id, workspaceId: workspace.id },
      permission: "workspace",
    });
    await mkdir(
      path.join(temp, "hub", "delegation-worktrees", failedDelegation.id),
      { recursive: true },
    );
    const failedAttempt = await setup.request.post(
      `${url}/api/delegations/${failedDelegation.id}/execute`,
      { data: { executor: "fixture" } },
    );
    assert.equal(failedAttempt.status(), 409);
    assert.equal((await failedAttempt.json()).code, "conflict");
    const listed = await setup.request.get(`${url}/api/delegations`);
    assert.ok(listed.ok(), await listed.text());
    const { delegations } = await listed.json();
    const failed = delegations.find((entry) => entry.id === failedDelegation.id);
    assert.equal(failed.execution.status, "failed");
    assert.equal(failed.execution.errorCode, "conflict");
  };

  const storageState = await setup.storageState();
  await verifyViewport(browser, url, storageState, 1440, seed);
  await verifyViewport(browser, url, storageState, 390, null);
  await verifyPresetWorkflow(browser, url, storageState, 1440, "en-US", userId);
  await verifyPresetWorkflow(browser, url, storageState, 390, "zh-CN", userId);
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
  assert.match(path.basename(target), /^aiaw-delegation-inbox-/);
  await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
