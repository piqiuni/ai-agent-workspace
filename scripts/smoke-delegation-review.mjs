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
const temp = await mkdtemp(path.join(tempBase, "aiaw-delegation-review-"));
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

function git(cwd, args) {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

async function checkViewport(
  browser,
  url,
  storageState,
  width,
  baseDelegationId,
  readyDelegationId,
  blockedDelegationId,
  mutate,
) {
  const context = await browser.newContext({
    storageState,
    viewport: { width, height: width === 390 ? 844 : 1000 },
    hasTouch: width === 820,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  await page.addInitScript(() => {
    localStorage.setItem("codex.prefs.locale", "en-US");
  });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(url);
  await page.getByRole("button", { name: "Settings" }).first().click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.waitFor();
  await settings
    .getByRole("tab", { name: "Security", exact: true })
    .click();
  assert.equal(
    await page
      .locator(".rail")
      .getByRole("button", { name: "Delegate task", exact: true })
      .count(),
    0,
    "Delegate task must not be a rail primary action",
  );
  const labs = settings.locator('[data-settings-section="labs"]');
  await labs
    .getByText("Creates a review plan only; it does not run an agent.", { exact: true })
    .waitFor();
  const openPlanner = labs.getByRole("button", { name: "Plan", exact: true });
  await openPlanner.click();
  let compose = page.getByRole("dialog", { name: "Delegate task" });
  await compose.waitFor();
  await compose.getByText("Plan only", { exact: true }).waitFor();
  const focusInsideDialog = () =>
    compose.evaluate((element) => element.contains(document.activeElement));
  assert.ok(await focusInsideDialog(), "dialog should focus a control on open");
  await page.keyboard.press("Escape");
  await compose.waitFor({ state: "detached" });
  assert.equal(
    await page.evaluate(() => document.activeElement?.textContent?.trim()),
    "Plan",
    "Escape should restore focus to the Labs planner",
  );
  await openPlanner.click();
  compose = page.getByRole("dialog", { name: "Delegate task" });
  await compose.waitFor();
  if (width === 390) {
    const composeMetrics = await compose.evaluate((element) => ({
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
    }));
    assert.ok(
      composeMetrics.scrollWidth <= composeMetrics.clientWidth + 1,
      JSON.stringify(composeMetrics),
    );
    await compose.getByRole("button", { name: "Cancel" }).click();
    await compose.waitFor({ state: "detached" });
  } else {
    await compose.getByRole("button", { name: "Cancel" }).focus();
    await page.keyboard.press("Tab");
    assert.ok(await focusInsideDialog(), "Tab should stay inside the dialog");
    await compose
      .locator("#delegation-source-agent option")
      .filter({ hasText: "Review planner" })
      .waitFor({ state: "attached" });
    const sourceAgentId = await compose
      .locator("#delegation-source-agent option")
      .filter({ hasText: "Review planner" })
      .getAttribute("value");
    await compose.locator("#delegation-source-agent").selectOption(sourceAgentId);
    await compose
      .locator("#delegation-target-workspace option")
      .first()
      .waitFor({ state: "attached" });
    assert.ok(await compose.locator("#delegation-source-agent").inputValue());
    assert.ok(await compose.locator("#delegation-target-workspace").inputValue());
    await compose.locator("#delegation-task").fill("Smoke task from the workbench composer");
    await compose.getByRole("button", { name: "Create plan" }).click();
    const review = page.getByRole("dialog", { name: "Delegation review" });
    await review.waitFor();
    await review.locator(".delegation-review-item").first().click();
    const taskField = review
      .locator(".delegation-review-field")
      .filter({ hasText: "Task" })
      .first()
      .locator(".delegation-review-value");
    assert.equal(await taskField.innerText(), "Smoke task from the workbench composer");
    await review.getByRole("button", { name: "Close delegation review" }).click();
    await review.waitFor({ state: "detached" });
  }
  await settings.getByRole("button", { name: "Review", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Delegation review" });
  await dialog.waitFor();
  await dialog.getByText("Decision only", { exact: true }).waitFor();
  const chips = dialog.locator(".delegation-review-item-foot .chip");
  await chips.filter({ hasText: "blocked_by_dependencies" }).first().waitFor();
  await chips.filter({ hasText: "ready" }).first().waitFor();
  await chips.filter({ hasText: "terminal" }).first().waitFor();
  assert.equal(await chips.filter({ hasText: "unknown" }).count(), 0);
  await dialog.getByText("Read-only scheduling projection").waitFor();
  await dialog.getByText("Blocked by", { exact: true }).waitFor();

  const rounds = dialog.locator(".delegation-rounds");
  await rounds.waitFor();
  await rounds.getByText("Rounds", { exact: true }).waitFor();
  const roundItems = await rounds.locator(".delegation-round-item").count();
  const roundEmpty = await rounds.locator(".delegation-rounds-empty").count();
  assert.ok(roundItems > 0 || roundEmpty > 0, "rounds need a frontier or empty state");
  assert.equal(await rounds.getByRole("button").count(), 0);
  assert.equal(await rounds.locator("input, textarea, select, form").count(), 0);
  const summaryStatus = rounds.locator(".delegation-rounds-summary-status");
  await summaryStatus.waitFor();
  const summaryText = (await summaryStatus.innerText()).trim();
  const summaryClass = await summaryStatus.getAttribute("class");
  if (summaryText !== "available") {
    assert.doesNotMatch(summaryClass ?? "", /chip--ok/, "non-success summary must not look successful");
  }

  await dialog
    .getByRole("button", { name: new RegExp(blockedDelegationId.slice(0, 8)) })
    .click();
  const dependsOn = dialog
    .locator(".delegation-review-field")
    .filter({ hasText: "Depends on" })
    .locator(".delegation-review-value");
  await dependsOn.waitFor();
  await dependsOn.filter({ hasText: readyDelegationId.slice(0, 8) }).waitFor();
  assert.equal(await dependsOn.innerText(), readyDelegationId.slice(0, 8));

  const intentValue = () =>
    dialog
      .locator(".delegation-review-field")
      .filter({ hasText: "Intent" })
      .first()
      .locator(".delegation-review-value");
  const stateValue = () =>
    dialog
      .locator(".delegation-review-field")
      .filter({ hasText: "Current state" })
      .first()
      .locator(".delegation-review-value");
  const actionButtons = () =>
    dialog.getByRole("button", {
      name: /Create pending intent|Cancel intent|Confirm intent/,
    });

  await dialog.getByText("Dispatch intent", { exact: true }).waitFor();
  await dialog
    .getByText("Recording an intent never dispatches", { exact: false })
    .waitFor();

  if (mutate) {
    assert.equal(await intentValue().innerText(), "not created");
    await dialog.getByRole("button", { name: "Create pending intent" }).click();
    await dialog.getByText("Preconditions", { exact: true }).waitFor();
    assert.equal(await intentValue().innerText(), "blocked");
    assert.equal(await stateValue().innerText(), "blocked");
    assert.match(
      await dialog
        .locator(".delegation-review-check")
        .filter({ hasText: "dependencies_terminal" })
        .innerText(),
      /fail/,
    );
    await dialog.getByRole("button", { name: "Cancel intent" }).click();
    await intentValue().filter({ hasText: "canceled" }).waitFor();
    assert.equal(await intentValue().innerText(), "canceled");
  } else {
    await intentValue().filter({ hasText: "canceled" }).waitFor();
  }
  assert.equal(await actionButtons().count(), 0);

  await dialog
    .getByRole("button", { name: new RegExp(readyDelegationId.slice(0, 8)) })
    .click();
  if (mutate) {
    await intentValue().filter({ hasText: "not created" }).waitFor();
    await dialog.getByRole("button", { name: "Create pending intent" }).click();
    await dialog.getByText("Preconditions", { exact: true }).waitFor();
    assert.equal(await intentValue().innerText(), "queued_for_confirmation");
    await dialog.getByRole("button", { name: "Confirm intent" }).click();
    await dialog
      .getByText("No task starts and no Provider is contacted", { exact: false })
      .waitFor();
    await dialog.getByRole("button", { name: "Confirm decision" }).click();
    await intentValue().filter({ hasText: "confirmed" }).waitFor();
    assert.equal(await intentValue().innerText(), "confirmed");
  } else {
    await intentValue().filter({ hasText: "confirmed" }).waitFor();
  }
  assert.equal(await actionButtons().count(), 0);

  await dialog
    .getByRole("button", { name: new RegExp(baseDelegationId.slice(0, 8)) })
    .click();
  await dialog.getByText("Base branch").waitFor();
  assert.match(await dialog.locator(".delegation-patch").innerText(), /Deterministic fixture executor/);
  assert.match(await dialog.locator(".delegation-stat").innerText(), /1 file changed/);
  const preflight = dialog.locator(".delegation-apply-preflight");
  await preflight.waitFor();
  await preflight.getByText("Apply preflight", { exact: true }).waitFor();
  await preflight.getByText("ready_for_human_confirmation", { exact: true }).waitFor();
  assert.match(await preflight.innerText(), /ready_for_human_confirmation/);
  assert.match(await preflight.innerText(), /manual_confirmation_only/);
  assert.match(await preflight.innerText(), /Human confirmation/);
  assert.match(await preflight.innerText(), /Execution authority/);
  assert.match(await preflight.innerText(), /none/);
  assert.equal(await preflight.getByRole("button").count(), 0);
  assert.equal(await dialog.getByRole("button", { name: /apply|merge|execute|cleanup/i }).count(), 0);

  const metrics = await page.evaluate(() => ({
    documentWidth: document.documentElement.scrollWidth,
    windowWidth: window.innerWidth,
    bodyWidth: document.body.scrollWidth,
  }));
  assert.ok(metrics.documentWidth <= metrics.windowWidth + 1, JSON.stringify(metrics));
  assert.ok(metrics.bodyWidth <= metrics.windowWidth + 1, JSON.stringify(metrics));
  const dialogMetrics = await dialog.evaluate((element) => ({
    scrollWidth: element.scrollWidth,
    clientWidth: element.clientWidth,
  }));
  assert.ok(dialogMetrics.scrollWidth <= dialogMetrics.clientWidth + 1, JSON.stringify(dialogMetrics));
  assert.deepEqual(errors, []);
  assert.ok(await dialog.evaluate((element) => element.contains(document.activeElement)));
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  assert.equal(
    await page.evaluate(() => document.activeElement?.textContent?.trim()),
    "Review",
    "Escape should restore focus to the Review entry",
  );
  await context.close();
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
  const username = "delegation-review-smoke";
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
  const { host } = await post("/api/hosts", { name: "Local review", kind: "local" });
  const { project } = await post("/api/projects", { name: "Review fixture" });
  const { workspace } = await post("/api/workspaces", {
    projectId: project.id,
    hostId: host.id,
    cwd: repo,
    branch: "master",
    kind: "checkout",
  });
  const verified = await post(`/api/workspaces/${workspace.id}/verify`, {});
  assert.equal(verified.verification.state, "verified");
  const agent = await post("/api/agents", { name: "Review planner" });
  const { delegation: baseDelegation } = await post("/api/delegations", {
    sourceAgentId: agent.agent.id,
    target: { providerId: "codex", hostId: host.id, workspaceId: workspace.id },
    permission: "workspace",
    acceptanceCommands: ["npm test"],
  });
  const executed = await post(`/api/delegations/${baseDelegation.id}/execute`, {
    executor: "fixture",
  });
  assert.equal(executed.execution.status, "completed_with_diff");
  assert.ok(executed.execution.receipt.changedFiles.length >= 1);
  const { delegation: readyDelegation } = await post("/api/delegations", {
    sourceAgentId: agent.agent.id,
    target: { providerId: "codex", hostId: host.id, workspaceId: workspace.id },
    permission: "workspace",
    dependsOn: [baseDelegation.id],
  });
  const { delegation: blockedDelegation } = await post("/api/delegations", {
    sourceAgentId: agent.agent.id,
    target: { providerId: "codex", hostId: host.id, workspaceId: workspace.id },
    permission: "workspace",
    dependsOn: [readyDelegation.id],
  });
  const queueResponse = await setup.request.get(`${url}/api/delegations/queue`);
  assert.ok(queueResponse.ok(), await queueResponse.text());
  const { queue } = await queueResponse.json();
  const queueStateOf = (id) =>
    queue.entries.find((entry) => entry.delegationId === id)?.queueState;
  assert.equal(queueStateOf(baseDelegation.id), "terminal");
  assert.equal(queueStateOf(readyDelegation.id), "ready");
  assert.equal(queueStateOf(blockedDelegation.id), "blocked_by_dependencies");
  await post("/api/delegation-reviews", {
    planIds: [baseDelegation.id, readyDelegation.id, blockedDelegation.id],
    maxRounds: 2,
  });

  const storageState = await setup.storageState();
  await checkViewport(
    browser,
    url,
    storageState,
    1440,
    baseDelegation.id,
    readyDelegation.id,
    blockedDelegation.id,
    true,
  );
  await checkViewport(
    browser,
    url,
    storageState,
    390,
    baseDelegation.id,
    readyDelegation.id,
    blockedDelegation.id,
    false,
  );
  await checkViewport(
    browser,
    url,
    storageState,
    820,
    baseDelegation.id,
    readyDelegation.id,
    blockedDelegation.id,
    false,
  );
  console.log("delegation review smoke passed");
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
  await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
