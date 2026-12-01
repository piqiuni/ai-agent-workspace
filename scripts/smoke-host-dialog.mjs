import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

const tempBase = await realpath(tmpdir());
const temp = await mkdtemp(path.join(tempBase, "agent-workspace-host-dialog-"));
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

async function openSettings(page, mobile = false) {
  if (mobile) {
    await page.getByRole("button", { name: "Open session list" }).click();
    await page.locator(".drawer-layer").waitFor();
  }
  await page.getByRole("button", { name: "Settings" }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.waitFor();
  return settings;
}

async function apiHosts(page, url) {
  const response = await page.request.get(`${url}/api/hosts`);
  assert.ok(response.ok(), `/api/hosts: ${response.status()}`);
  return (await response.json()).hosts;
}

async function verifyDesktop(browser, url, storageState) {
  const context = await browser.newContext({
    storageState,
    viewport: { width: 1440, height: 900 },
  });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(12_000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const telemetryHits = [];
    page.on("request", (request) => {
      const pathname = new URL(request.url()).pathname;
      if (/^\/api\/hosts\/[^/]+\/telemetry$/.test(pathname)) telemetryHits.push(pathname);
    });
    await page.goto(url);

    let settings = await openSettings(page);
    await page.waitForTimeout(400);
    assert.equal(
      telemetryHits.length,
      0,
      "opening Settings must not sample resources",
    );
    assert.equal(
      await settings.getByRole("button", { name: "Refresh resources", exact: true }).count(),
      1,
    );
    const localRow = settings.locator(".host-item", { hasText: "Local Claude fixture" });
    await localRow
      .getByRole("button", { name: "Enable Local Claude fixture", exact: true })
      .click();
    await localRow
      .getByRole("button", { name: "Probe Local Claude fixture", exact: true })
      .waitFor();
    const sampledBeforeRefresh = telemetryHits.length;
    const [refreshed] = await Promise.all([
      page.waitForResponse((response) =>
        /\/api\/hosts\/[^/]+\/telemetry$/.test(new URL(response.url()).pathname),
      ),
      settings.getByRole("button", { name: "Refresh resources", exact: true }).click(),
    ]);
    assert.ok(refreshed.ok(), `refresh resources: ${refreshed.status()}`);
    assert.ok(
      telemetryHits.length > sampledBeforeRefresh,
      "explicit refresh must sample resources",
    );
    await settings.getByRole("button", { name: "Add host", exact: true }).click();
    let dialog = page.getByRole("dialog", { name: "Add host" });
    await dialog.waitFor();

    assert.equal(await dialog.locator("#ssh-known-hosts").count(), 0);
    assert.equal(await dialog.locator("#codex-ssh-transport").count(), 0);
    // Claude binary is a local-only control: visible for the default Local
    // kind, hidden once the connection kind becomes SSH.
    assert.equal(await dialog.locator("#claude-bin").count(), 1);
    await dialog.getByRole("button", { name: "SSH", exact: true }).click();
    assert.equal(await dialog.locator("#claude-bin").count(), 0);

    const knownHosts = dialog.locator("#ssh-known-hosts");
    const transport = dialog.locator("#codex-ssh-transport");
    await knownHosts.waitFor();
    assert.equal(await transport.inputValue(), "proxy");

    await dialog.locator("#host-name").fill("SSH create fixture");
    await dialog.locator("#ssh-target").fill("fixture.invalid");
    await knownHosts.fill("/fixture/create_known_hosts");
    await transport.selectOption("managed-websocket");
    const disable = dialog.locator(".host-enabled-control button");
    assert.match(await disable.getAttribute("aria-label"), /^Disable /);
    assert.equal(await disable.getAttribute("aria-pressed"), "true");
    await disable.click();
    assert.equal(await disable.getAttribute("aria-pressed"), "false");

    const [created] = await Promise.all([
      page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === "/api/hosts" &&
          response.request().method() === "POST",
      ),
      dialog.getByRole("button", { name: "Save", exact: true }).click(),
    ]);
    assert.ok(created.ok(), `create host: ${created.status()}`);
    await page.getByRole("button", { name: "Close host dialog" }).click();

    let createdHost = (await apiHosts(page, url)).find(
      (host) => host.name === "SSH create fixture",
    );
    assert.ok(createdHost);
    assert.equal(createdHost.sshKnownHostsPath, "/fixture/create_known_hosts");
    assert.equal(createdHost.codexSshTransport, "managed-websocket");
    assert.equal(createdHost.enabled, false);

    settings = await openSettings(page);
    await settings.getByRole("button", { name: "Edit SSH edit fixture" }).click();
    dialog = page.getByRole("dialog", { name: "Edit host" });
    await dialog.waitFor();
    assert.equal(await dialog.locator("#ssh-known-hosts").inputValue(), "/fixture/edit_known_hosts");
    assert.equal(await dialog.locator("#codex-ssh-transport").inputValue(), "managed-websocket");

    const [updated] = await Promise.all([
      page.waitForResponse(
        (response) =>
          /^\/api\/hosts\/[^/]+$/.test(new URL(response.url()).pathname) &&
          response.request().method() === "PATCH",
      ),
      dialog.getByRole("button", { name: "Save", exact: true }).click(),
    ]);
    assert.ok(updated.ok(), `update host: ${updated.status()}`);
    await page.getByRole("button", { name: "Close host dialog" }).click();

    const editedHost = (await apiHosts(page, url)).find(
      (host) => host.name === "SSH edit fixture",
    );
    assert.ok(editedHost);
    assert.equal(editedHost.sshKnownHostsPath, "/fixture/edit_known_hosts");
    assert.equal(editedHost.codexSshTransport, "managed-websocket");

    settings = await openSettings(page);
    await settings.getByRole("button", { name: "Edit SSH proxy fixture" }).click();
    dialog = page.getByRole("dialog", { name: "Edit host" });
    await dialog.waitFor();
    assert.equal(await dialog.locator("#codex-ssh-transport").inputValue(), "proxy");
    assert.equal(await dialog.getByRole("button", { name: "SSH", exact: true }).isVisible(), true);
    assert.equal(await page.locator(".host-transport-hint").innerText(), "Starts codex app-server proxy over SSH.");
    await page.getByRole("button", { name: "Close host dialog" }).click();

    settings = await openSettings(page);
    await settings.getByRole("button", { name: "Edit Local Claude fixture" }).click();
    dialog = page.getByRole("dialog", { name: "Edit host" });
    await dialog.waitFor();
    const claudeBin = dialog.locator("#claude-bin");
    assert.equal(await claudeBin.inputValue(), "/fixture/claude");
    await claudeBin.fill("/fixture/claude-next");
    const [claudeUpdated] = await Promise.all([
      page.waitForResponse(
        (response) =>
          /^\/api\/hosts\/[^/]+$/.test(new URL(response.url()).pathname) &&
          response.request().method() === "PATCH",
      ),
      dialog.getByRole("button", { name: "Save", exact: true }).click(),
    ]);
    assert.ok(claudeUpdated.ok(), `update claude binary: ${claudeUpdated.status()}`);
    await page.getByRole("button", { name: "Close host dialog" }).click();
    const localClaudeHost = (await apiHosts(page, url)).find(
      (host) => host.name === "Local Claude fixture",
    );
    assert.ok(localClaudeHost);
    assert.equal(localClaudeHost.claudeBin, "/fixture/claude-next");

    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}

async function verifyNarrow(browser, url, storageState) {
  const context = await browser.newContext({
    storageState,
    viewport: { width: 390, height: 844 },
  });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(12_000);
    await page.goto(url);
    const settings = await openSettings(page, true);
    await settings.getByRole("button", { name: "Edit SSH edit fixture" }).click();
    const dialog = page.getByRole("dialog", { name: "Edit host" });
    await dialog.waitFor();

    const metrics = await dialog.evaluate((element) => ({
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
    }));
    assert.ok(
      metrics.scrollWidth <= metrics.clientWidth + 1,
      JSON.stringify(metrics),
    );
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
    );

    for (const selector of ["#ssh-known-hosts", "#codex-ssh-transport", ".host-transport-hint"]) {
      const box = await dialog.locator(selector).boundingBox();
      assert.ok(box, `${selector} has no layout box`);
      assert.ok(box.x >= 0 && box.x + box.width <= 390, `${selector} overflows the viewport`);
    }
  } finally {
    await context.close();
  }
}

async function verifyCompact(browser, url, storageState) {
  const context = await browser.newContext({
    storageState,
    viewport: { width: 360, height: 740 },
  });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(12_000);
    await page.goto(url);
    const settings = await openSettings(page, true);

    const drawer = await settings.evaluate((element) => ({
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
    }));
    assert.ok(
      drawer.scrollWidth <= drawer.clientWidth + 1,
      `settings drawer overflows at 360px: ${JSON.stringify(drawer)}`,
    );

    const heads = settings.locator(".settings-section-head");
    const headCount = await heads.count();
    for (let index = 0; index < headCount; index += 1) {
      const metrics = await heads.nth(index).evaluate((element) => ({
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
      }));
      assert.ok(
        metrics.scrollWidth <= metrics.clientWidth + 1,
        `settings section header overflows at 360px: ${JSON.stringify({ index, ...metrics })}`,
      );
    }

    // Disabled hosts are hidden from the rail, so the summary reports them
    // separately instead of diluting the online ratio.
    const summaries = await settings.locator(".settings-section-count").allInnerTexts();
    const summary = summaries.find((text) => /(online|disabled)$/.test(text.trim()));
    assert.ok(summary, `no host summary at 360px: ${JSON.stringify(summaries)}`);
    assert.match(summary, /\d+\/\d+ online/);
    assert.match(summary, /\d+ disabled/);
  } finally {
    await context.close();
  }
}

try {
  const hubPort = await freePort();
  const url = `http://127.0.0.1:${hubPort}`;
  const username = "host-dialog-smoke";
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
  const post = async (pathname, data) => {
    const response = await setup.request.post(`${url}${pathname}`, { data });
    assert.ok(response.ok(), `${pathname}: ${response.status()}`);
    return response.json();
  };
  await post("/api/auth/login", { username, password });
  await post("/api/hosts", {
    name: "SSH edit fixture",
    kind: "ssh",
    sshTarget: "fixture.invalid",
    sshKnownHostsPath: "/fixture/edit_known_hosts",
    codexSshTransport: "managed-websocket",
    enabled: false,
  });
  await post("/api/hosts", {
    name: "SSH proxy fixture",
    kind: "ssh",
    sshTarget: "fixture.invalid",
    enabled: false,
  });
  await post("/api/hosts", {
    name: "Local Claude fixture",
    kind: "local",
    claudeBin: "/fixture/claude",
    enabled: false,
  });
  const storageState = await setup.storageState();

  await verifyDesktop(browser, url, storageState);
  await verifyNarrow(browser, url, storageState);
  await verifyCompact(browser, url, storageState);
  await setup.close();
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
  assert.match(path.basename(target), /^agent-workspace-host-dialog-/);
  await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
