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

async function openInbox(page) {
  const width = page.viewportSize()?.width ?? 0;
  const workbench = page.locator(".workbench");
  if (width === 390) {
    await workbench.getByRole("button", { name: "Open session list" }).click();
    await page.locator(".rail--drawer").waitFor();
    await page.locator('.rail--drawer button[aria-label="Approval inbox"]').click();
    return;
  }
  await page.locator('.rail-top button[aria-label="Approval inbox"]').click();
}

async function verifyViewport(browser, url, storageState, width, seed) {
  const context = await browser.newContext({
    storageState,
    viewport: { width, height: width === 390 ? 844 : 1000 },
  });
  try {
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
    await inbox.locator(".approval-inbox-section-head").waitFor();

    if (seed) {
      await inbox.getByText("No failed or reviewable delegation results", { exact: true }).waitFor();
      await inbox.getByRole("button", { name: "Close approval inbox" }).click();
      await inbox.waitFor({ state: "detached" });
      await seed();
      await page.reload();
      await openInbox(page);
      await inbox.waitFor();
    }

    const rows = inbox.locator(".approval-inbox-section .approval-inbox-row");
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
    const diffRow = inbox
      .locator(".approval-inbox-section .approval-inbox-row")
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
