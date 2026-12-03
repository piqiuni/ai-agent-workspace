import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

const tempBase = await realpath(tmpdir());
const temp = await mkdtemp(path.join(tempBase, "agent-workspace-remote-security-"));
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
  for (let attempt = 0; attempt < 80 && child.exitCode === null; attempt++) {
    const response = await fetch(url, { signal: AbortSignal.timeout(1_000) }).catch(() => null);
    if (response?.ok) return response;
    await delay(100);
  }
  throw new Error(`Fixture did not start: ${url}`);
}

function lanCandidates() {
  const candidates = [];
  for (const [name, entries] of Object.entries(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family !== "IPv4" || entry.internal || entry.address.startsWith("169.254.")) {
        continue;
      }
      const score = /WSL|vEthernet|Hyper-V/i.test(name)
        ? 10
        : /^(10\.|192\.168\.)/.test(entry.address)
          ? 0
          : 2;
      candidates.push({ address: entry.address, name, score });
    }
  }
  return candidates.sort((left, right) => left.score - right.score);
}

async function reachableLan(port, child) {
  const candidates = lanCandidates();
  for (const candidate of candidates) {
    if (child.exitCode !== null) break;
    const url = `http://${candidate.address}:${port}`;
    const response = await fetch(`${url}/api/health`, {
      signal: AbortSignal.timeout(2_000),
    }).catch(() => null);
    if (response?.ok) return { url, response, address: candidate.address, name: candidate.name };
  }
  throw new Error(
    `no non-loopback IPv4 address is reachable: ${candidates
      .map((candidate) => `${candidate.address} (${candidate.name})`)
      .join(", ")}`,
  );
}

try {
  const port = await freePort();
  const loopbackUrl = `http://127.0.0.1:${port}`;
  const username = "remote-security-smoke";
  const password = randomBytes(24).toString("hex");
  const hub = spawn(process.execPath, ["server/dist/index.js"], {
    env: {
      ...process.env,
      HOST: "0.0.0.0",
      PORT: String(port),
      CODEX_HUB_DATA: temp,
      CODEX_HUB_ADMIN_USER: username,
      CODEX_HUB_ADMIN_PASSWORD: password,
      CODEX_HUB_SECRET: randomBytes(32).toString("hex"),
      CODEX_HUB_REMOTE_SECURITY_MODE: "",
    },
    stdio: ["ignore", "inherit", "inherit"],
    windowsHide: true,
  });
  children.push(hub);

  await ready(`${loopbackUrl}/api/health`, hub);
  const lan = await reachableLan(port, hub);
  const url = lan.url;
  const health = lan.response;
  console.log(`remote-security LAN fixture: ${url} (${lan.name})`);
  const csp = health.headers.get("content-security-policy");
  assert.ok(csp, "non-loopback bind must emit Content-Security-Policy");
  assert.match(csp, /script-src 'self'/);
  assert.match(csp, /connect-src 'self' ws: wss:/);
  assert.doesNotMatch(csp, /unsafe-eval/);
  const assets = await readdir(path.join(process.cwd(), "web", "dist", "assets"));
  const xtermScript = assets.find((name) => /^vendor-xterm-.*\.js$/.test(name));
  const xtermStyles = assets.find((name) => /^vendor-xterm-.*\.css$/.test(name));
  assert.ok(xtermScript && xtermStyles, "xterm build assets were not found");

  browser = await chromium.launch({
    channel: process.env.PLAYWRIGHT_CHANNEL || "msedge",
    args: ["--no-proxy-server"],
  });
  let storageState;
  {
    const firstRun = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await firstRun.addInitScript(() => {
      window.__cspViolations = [];
      document.addEventListener("securitypolicyviolation", (event) => {
        window.__cspViolations.push({
          directive: event.effectiveDirective,
          blockedURI: event.blockedURI,
        });
      });
    });
    const page = await firstRun.newPage();
    const pageErrors = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.goto(url);
    await page.locator(".login-card").waitFor();
    assert.deepEqual(pageErrors, [], "first-run page errors");
    assert.deepEqual(await page.evaluate(() => window.__cspViolations), [], "first-run CSP violations");
    assert.match(
      await page.evaluate(() => document.documentElement.dataset.theme ?? ""),
      /^(light|dark)$/,
    );
    await page.locator('input[name="username"]').fill(username);
    await page.locator('input[name="password"]').fill(password);
    await page.locator(".login-submit").click();
    await page.locator(".workspace-header").waitFor();
    assert.deepEqual(pageErrors, [], "login page errors");
    assert.deepEqual(await page.evaluate(() => window.__cspViolations), [], "login CSP violations");

    const csrfFromRequest = await firstRun.request.get(`${url}/api/auth/csrf`);
    const setCookie = csrfFromRequest.headers()["set-cookie"] ?? "";
    assert.match(setCookie, /ch_csrf=/);
    assert.doesNotMatch(setCookie, /;\s*secure/i);

    const descriptor = await page.evaluate(async () => {
      const response = await fetch("/api/auth/remote-entry");
      return response.json();
    });
    assert.equal(descriptor.csrf.status, "enforced");
    assert.equal(descriptor.csp.status, "set");
    assert.equal(descriptor.csp.policy, csp);
    assert.equal(descriptor.boundary.deploymentMode, "lan-http");
    assert.equal(descriptor.boundary.bindMode, "non-loopback");
    assert.equal(descriptor.boundary.scheme, "http");
    assert.equal(descriptor.boundary.forwardedProto, null);
    assert.equal(descriptor.boundary.trustedProxies, false);
    assert.equal(descriptor.boundary.csrfEnforced, true);
    assert.equal(descriptor.boundary.cspSet, true);
    assert.equal(descriptor.boundary.secureCookie, false);

    const csrfRoundTrip = await page.evaluate(async () => {
      const withoutToken = await fetch("/api/auth/device-pairing", { method: "POST" });
      const denied = {
        status: withoutToken.status,
        body: await withoutToken.json(),
      };
      const tokenResponse = await fetch("/api/auth/csrf");
      const tokenBody = await tokenResponse.json();
      const withToken = await fetch("/api/auth/device-pairing", {
        method: "POST",
        headers: { "X-CSRF-Token": tokenBody.token },
      });
      return {
        denied,
        tokenStatus: tokenResponse.status,
        tokenMode: tokenBody.mode,
        acceptedStatus: withToken.status,
      };
    });
    assert.equal(csrfRoundTrip.denied.status, 403);
    assert.equal(csrfRoundTrip.denied.body.code, "csrf_token_invalid");
    assert.equal(csrfRoundTrip.tokenStatus, 200);
    assert.equal(csrfRoundTrip.tokenMode, "remote-secure");
    assert.equal(csrfRoundTrip.acceptedStatus, 201);

    await page.evaluate(
      async ({ script, style }) => {
        const link = document.createElement("link");
        link.rel = "stylesheet";
        link.href = style;
        document.head.appendChild(link);
        await new Promise((resolve, reject) => {
          link.addEventListener("load", resolve, { once: true });
          link.addEventListener("error", reject, { once: true });
        });
        await import(script);
      },
      { script: `/assets/${xtermScript}`, style: `/assets/${xtermStyles}` },
    );
    assert.deepEqual(await page.evaluate(() => window.__cspViolations), [], "xterm CSP violations");

    await page
      .locator('button[aria-label="Settings"], button[aria-label="设置"]')
      .first()
      .click();
    const settings = page.locator(".settings-drawer");
    await settings.waitFor();
    await settings.locator("#settings-group-security").click();
    const remoteSection = settings.locator('[data-settings-section="remote-entry"]');
    await remoteSection.locator(".remote-entry-value").first().waitFor();
    const remoteValues = await remoteSection.locator(".remote-entry-value").allInnerTexts();
    assert.ok(
      remoteValues.some((value) => /LAN HTTP|局域网 HTTP/.test(value)),
      `entry mode was ${remoteValues.join(" | ")}`,
    );
    assert.ok(
      remoteValues.some((value) => /^http \((direct|直接)\)$/.test(value)),
      `scheme was ${remoteValues.join(" | ")}`,
    );
    assert.match(
      await remoteSection.locator(".settings-note").innerText(),
      /trusted network|可信网络/,
      "LAN HTTP action must point at a TLS proxy or tunnel",
    );
    await page.keyboard.press("Escape");
    await settings.waitFor({ state: "hidden" });
    storageState = await firstRun.storageState();
    await firstRun.close();
    console.log("remote-security HTTP LAN first-run/login/CSRF smoke passed");
  }

  for (const width of [390]) {
    const context = await browser.newContext({
      storageState,
      viewport: { width, height: width === 390 ? 844 : 900 },
    });
    await context.addInitScript(() => {
      window.__cspViolations = [];
      document.addEventListener("securitypolicyviolation", (event) => {
        window.__cspViolations.push({
          directive: event.effectiveDirective,
          blockedURI: event.blockedURI,
          sourceFile: event.sourceFile,
        });
      });
    });
    const page = await context.newPage();
    const pageErrors = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    try {
      await page.goto(url);
      await page.locator(".workspace-header").waitFor();
      assert.deepEqual(pageErrors, [], `page errors at ${width}px`);
      const violations = await page.evaluate(() => window.__cspViolations);
      assert.deepEqual(violations, [], `CSP violations at ${width}px`);
      const blockedResponses = [];
      page.on("response", (response) => {
        if (
          response.status() >= 400 &&
          !response.url().endsWith("/api/auth/device-pairing")
        ) {
          blockedResponses.push(`${response.status()} ${response.url()}`);
        }
      });
      const descriptor = await page.evaluate(async () => {
        const response = await fetch("/api/auth/remote-entry");
        return response.json();
      });
      assert.equal(descriptor.csrf.status, "enforced");
      assert.equal(descriptor.csp.status, "set");
      assert.equal(descriptor.csp.policy, csp);

      const csrfRoundTrip = await page.evaluate(async () => {
        const withoutToken = await fetch("/api/auth/device-pairing", { method: "POST" });
        const denied = {
          status: withoutToken.status,
          body: await withoutToken.json(),
        };
        const tokenResponse = await fetch("/api/auth/csrf");
        const tokenBody = await tokenResponse.json();
        const withToken = await fetch("/api/auth/device-pairing", {
          method: "POST",
          headers: { "X-CSRF-Token": tokenBody.token },
        });
        return {
          denied,
          tokenStatus: tokenResponse.status,
          tokenMode: tokenBody.mode,
          acceptedStatus: withToken.status,
        };
      });
      assert.equal(csrfRoundTrip.denied.status, 403);
      assert.equal(csrfRoundTrip.denied.body.code, "csrf_token_invalid");
      assert.equal(csrfRoundTrip.tokenStatus, 200);
      assert.equal(csrfRoundTrip.tokenMode, "remote-secure");
      assert.ok(
        csrfRoundTrip.acceptedStatus === 201 || csrfRoundTrip.acceptedStatus === 409,
        `CSRF-approved mutation returned ${csrfRoundTrip.acceptedStatus}`,
      );

      // TerminalPanel loads xterm only once a session is selected. Exercise the
      // emitted assets directly so CSP covers the same script/style sources.
      await page.evaluate(
        async ({ script, style }) => {
          const link = document.createElement("link");
          link.rel = "stylesheet";
          link.href = style;
          document.head.appendChild(link);
          await new Promise((resolve, reject) => {
            link.addEventListener("load", resolve, { once: true });
            link.addEventListener("error", reject, { once: true });
          });
          await import(script);
        },
        { script: `/assets/${xtermScript}`, style: `/assets/${xtermStyles}` },
      );
      assert.deepEqual(
        await page.evaluate(() => window.__cspViolations),
        [],
        `xterm CSP violations at ${width}px`,
      );
      assert.deepEqual(blockedResponses, [], `failed responses at ${width}px`);
      console.log(`remote-security smoke passed at ${width}px`);
    } finally {
      await context.close();
    }
  }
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
  assert.match(path.basename(target), /^agent-workspace-remote-security-/);
  await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
