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

async function checkViewport(browser, url, storageState, width) {
  const context = await browser.newContext({
    storageState,
    viewport: { width, height: width === 390 ? 844 : 1000 },
  });
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(url);
  if (width === 390) {
    await page.locator(".mobile-menu").click();
    await page.locator(".rail--drawer").getByRole("button", { name: "Settings" }).click();
  } else {
    await page.getByRole("button", { name: "Settings" }).click();
  }
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.waitFor();
  await settings.getByRole("button", { name: "Review", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Delegation review" });
  await dialog.waitFor();
  await dialog.getByText("Read-only").waitFor();
  await dialog.getByText("Base branch").waitFor();
  assert.match(await dialog.locator(".delegation-patch").innerText(), /Deterministic fixture executor/);
  assert.match(await dialog.locator(".delegation-stat").innerText(), /1 file changed/);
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
  const { delegation } = await post("/api/delegations", {
    sourceAgentId: agent.agent.id,
    target: { providerId: "codex", hostId: host.id, workspaceId: workspace.id },
    permission: "workspace",
    acceptanceCommands: ["npm test"],
  });
  const executed = await post(`/api/delegations/${delegation.id}/execute`, { executor: "fixture" });
  assert.equal(executed.execution.status, "completed_with_diff");
  assert.ok(executed.execution.receipt.changedFiles.length >= 1);

  const storageState = await setup.storageState();
  await checkViewport(browser, url, storageState, 1440);
  await checkViewport(browser, url, storageState, 390);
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
