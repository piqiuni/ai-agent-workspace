import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

const tempBase = await realpath(tmpdir());
const temp = await mkdtemp(path.join(tempBase, "aiaw-quick-compose-"));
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

function start(entry, args, env = {}) {
  const child = spawn(process.execPath, [entry, ...args], {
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
  throw new Error(`Preview did not start: ${url}`);
}

function descriptor(hostId, provider, send) {
  return {
    hostId,
    provider,
    availability: "available",
    runtimeStatus: "online",
    version: "fixture",
    probe: null,
    capabilities: {
      discover: "supported",
      read: "supported",
      stream: "supported",
      send,
      interrupt: "unsupported",
      approval: "unsupported",
      fork: "unsupported",
      slash: "unsupported",
      mention: "unsupported",
      terminal: "unsupported",
    },
  };
}

try {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const preview = start(
    path.resolve("node_modules/vite/bin/vite.js"),
    ["preview", "--config", "web/vite.config.ts", "--host", "127.0.0.1", "--port", String(port), "--strictPort"],
  );
  await ready(url, preview);

  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || "msedge" });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addInitScript(() => {
    localStorage.setItem("codex.prefs.locale", "en-US");
  });
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  const errors = [];
  const searchTerms = [];
  const messageRequests = [];
  page.on("pageerror", (error) => errors.push(error.message));

  const host = { id: "host-1", name: "Quick Compose fixture", status: "online" };
  const sessions = [
    {
      id: "codex-session",
      nativeId: "native-codex-session",
      title: "Codex restricted task",
      provider: "codex",
      hostId: host.id,
      hostName: host.name,
      identityKey: "codex:host-1:native-codex-session",
      status: "idle",
    },
    {
      id: "agy-session",
      nativeId: "native-agy-session",
      conversationId: "agy-conversation",
      title: "AGY test task",
      provider: "agy",
      hostId: host.id,
      hostName: host.name,
      identityKey: "agy:host-1:native-agy-session",
      status: "running",
    },
  ];

  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const requestUrl = new URL(request.url());
    const pathname = requestUrl.pathname;

    if (request.method() === "GET" && pathname === "/api/me") {
      return route.fulfill({ json: { user: { id: "user-1", username: "smoke-user", role: "admin" } } });
    }
    if (request.method() === "GET" && pathname === "/api/hosts") {
      return route.fulfill({ json: { hosts: [host] } });
    }
    if (request.method() === "GET" && pathname === "/api/sessions") {
      const term = requestUrl.searchParams.get("q")?.toLowerCase() ?? "";
      searchTerms.push(term);
      const matching = sessions.filter((session) => session.title.toLowerCase().includes(term));
      return route.fulfill({ json: { sessions: matching, warnings: [] } });
    }
    if (request.method() === "GET" && pathname === "/api/providers") {
      return route.fulfill({
        json: {
          providers: [
            descriptor(host.id, "codex", "unknown"),
            descriptor(host.id, "agy", "supported"),
          ],
        },
      });
    }
    if (
      request.method() === "POST"
      && pathname === `/api/hosts/${host.id}/agy/conversations/agy-conversation/messages`
    ) {
      messageRequests.push(request.postDataJSON());
      return route.fulfill({ json: { ok: true, mode: "accepted" } });
    }
    return route.fulfill({ status: 404, json: { error: { message: `Unexpected fixture request: ${pathname}` } } });
  });

  await page.goto(`${url}/?quick=1`);
  await page.getByText("Quick Compose", { exact: true }).waitFor();
  await page.getByText("Sending is not available for this Provider on the selected Host.").waitFor();
  assert.equal(await page.getByRole("textbox", { name: "Message" }).isDisabled(), true);
  await page.waitForFunction(
    () => document.activeElement?.getAttribute("aria-label") === "Search conversations",
    null,
    { timeout: 5_000 },
  );

  const search = page.getByLabel("Search conversations");
  const searchResponse = page.waitForResponse((response) => {
    const responseUrl = new URL(response.url());
    return responseUrl.pathname === "/api/sessions" && responseUrl.searchParams.get("q") === "AGY";
  });
  await search.fill("AGY");
  assert.equal((await searchResponse).status(), 200);
  await page.getByRole("button", { name: /AGY test task/ }).click();
  const message = page.getByRole("textbox", { name: "Message" });
  await page.waitForFunction(() => {
    const textarea = document.querySelector(".quick-compose__editor textarea");
    return textarea instanceof HTMLTextAreaElement && !textarea.disabled;
  });
  await page.waitForFunction(
    () => document.activeElement === document.querySelector(".quick-compose__editor textarea"),
    null,
    { timeout: 5_000 },
  );

  await message.fill("/model");
  await page.keyboard.press("Control+Enter");
  await page.getByText("Native slash commands are not available in this composer.").waitFor();
  assert.equal(messageRequests.length, 0, "unsupported native slash input must not be sent");

  await message.fill("Please run the tests for this task.");
  const sendRequest = page.waitForRequest((request) =>
    request.method() === "POST"
    && new URL(request.url()).pathname === `/api/hosts/${host.id}/agy/conversations/agy-conversation/messages`,
  );
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const sent = await sendRequest;
  assert.deepEqual(sent.postDataJSON(), { text: "Please run the tests for this task." });
  await page.waitForFunction(() => {
    const textarea = document.querySelector(".quick-compose__editor textarea");
    return textarea instanceof HTMLTextAreaElement && textarea.value === "";
  });
  assert.equal(messageRequests.length, 1);
  assert.ok(searchTerms.includes("agy"));

  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      true,
      `quick compose should not overflow at ${width}px`,
    );
  }
  assert.deepEqual(errors, []);
  await context.close();
  console.log("Quick Compose smoke passed: search, fail-closed capability, slash protection, send, and 1440px/390px layouts.");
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
  assert.match(path.basename(target), /^aiaw-quick-compose-/);
  await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
