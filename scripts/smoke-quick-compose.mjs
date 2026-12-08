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
      interrupt: "supported",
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
  const createdSessions = [];
  let quickSettings = {
    enabled: true,
    shortcut: "Ctrl+Shift+Space",
    defaultMode: "temporary",
    defaultProject: null,
    defaultProvider: "auto",
    alwaysOnTop: false,
    hideOnBlurWhenUnpinned: true,
    startCompact: true,
    rememberBounds: true,
    reopenBehavior: "resume-recent",
    autoNewMinutes: 30,
    retentionDays: 14,
  };
  page.on("pageerror", (error) => errors.push(error.message));

  const host = { id: "host-1", name: "Quick Compose fixture", kind: "local", status: "online", enabled: true };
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
  const tempHistory = [
    {
      identityKey: "agy:host-1:temp-1",
      hostId: host.id,
      hostName: host.name,
      provider: "agy",
      sessionId: "agy:temp-1",
      title: "Existing scratch thread",
      preview: "Quick follow-up",
      updatedAt: Date.now() - 60_000,
      tags: [],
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
    if (request.method() === "GET" && pathname === "/api/projects") {
      return route.fulfill({
        json: {
          projects: [
            {
              id: "proj-1",
              userId: "user-1",
              name: "Sovrel Workspace",
              createdAt: 1,
              updatedAt: 1,
              workspaces: [
                {
                  id: "ws-1",
                  projectId: "proj-1",
                  hostId: host.id,
                  cwd: "/repo/sovrel",
                  branch: "main",
                  kind: "checkout",
                  parentWorkspaceId: null,
                },
              ],
            },
          ],
        },
      });
    }
    if (request.method() === "GET" && pathname === "/api/quick-window/settings") {
      return route.fulfill({ json: { settings: quickSettings } });
    }
    if (request.method() === "PUT" && pathname === "/api/quick-window/settings") {
      quickSettings = { ...quickSettings, ...request.postDataJSON() };
      return route.fulfill({ json: { settings: quickSettings } });
    }
    if (request.method() === "GET" && pathname === "/api/quick-window/history") {
      return route.fulfill({ json: { items: tempHistory, total: tempHistory.length } });
    }
    if (request.method() === "POST" && pathname === "/api/quick-window/sessions") {
      const input = request.postDataJSON();
      createdSessions.push(input);
      return route.fulfill({
        json: {
          mode: input.mode ?? "temporary",
          provider: "agy",
          hostId: host.id,
          sessionId: "agy:temp-created",
          identityKey: "agy:host-1:temp-created",
          ephemeral: input.mode !== "project",
          cwd: "/tmp/quick-scratch",
          workspaceId: input.workspaceId ?? null,
          projectId: null,
          session: {
            id: "agy:temp-created",
            nativeId: "temp-created",
            conversationId: "temp-created",
            title: "Hello temporary chat",
            provider: "agy",
            hostId: host.id,
            hostName: host.name,
            identityKey: "agy:host-1:temp-created",
            status: "running",
            ephemeral: true,
          },
        },
      });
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
    if (request.method() === "GET" && pathname.includes("/agy/conversations/") && pathname.endsWith("/stream")) {
      const payload = JSON.stringify({
        session: sessions[1],
        turns: [],
        usage: null,
        hasOlder: false,
      });
      return route.fulfill({
        status: 200,
        contentType: "text/event-stream",
        body: `event: snapshot\ndata: ${payload}\n\n`,
      });
    }
    if (request.method() === "GET" && pathname.includes("/agy/conversations/")) {
      return route.fulfill({ json: { session: sessions[1], turns: [], provider: "agy" } });
    }
    if (
      request.method() === "POST"
      && (pathname === `/api/hosts/${host.id}/agy/conversations/temp-created/messages`
        || pathname === `/api/hosts/${host.id}/agy/conversations/agy-conversation/messages`)
    ) {
      messageRequests.push({ pathname, body: request.postDataJSON() });
      return route.fulfill({ json: { ok: true, mode: "accepted" } });
    }
    return route.fulfill({ status: 404, json: { error: { message: `Unexpected fixture request: ${pathname}` } } });
  });

  await page.goto(`${url}/?quick=1`);
  await page.locator('[data-qw-mode="temporary"][data-qw-expanded="false"]').waitFor();

  // Temporary mode auto-resolves AGY (supported) and focuses textarea.
  await page.waitForFunction(() => {
    const textarea = document.querySelector(".quick-compose__editor textarea");
    return textarea instanceof HTMLTextAreaElement && !textarea.disabled;
  });

  // Switch provider to Codex -> fail-closed capability notice.
  await page.locator('[data-qw-mode-pill="true"]').click();
  await page.locator('[data-qw-pick-provider="codex"]').click();
  await page.getByText("Sending is not available for this Provider on the selected Host.").waitFor();
  await page.waitForFunction(() => {
    const textarea = document.querySelector(".quick-compose__editor textarea");
    return textarea instanceof HTMLTextAreaElement && textarea.disabled;
  });

  // Switch back to AGY and close picker.
  await page.locator('[data-qw-pick-provider="agy"]').click();
  await page.locator('[data-qw-mode-pill="true"]').click();

  const message = page.getByRole("textbox", { name: "Message" });
  await message.fill("/model");
  await page.keyboard.press("Control+Enter");
  await page.getByText("Native slash commands are not available in this composer.").waitFor();
  assert.equal(messageRequests.length, 0, "unsupported native slash input must not be sent");

  // Send in temporary mode -> creates ephemeral session, expands Quick Window, keeps open.
  await message.fill("Hello temporary chat");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await page.locator('[data-qw-expanded="true"]').waitFor();
  await page.locator('[data-qw-transcript="true"]').getByText("Hello temporary chat").waitFor();
  assert.equal(createdSessions.length, 1);
  assert.equal(createdSessions[0].mode, "temporary");
  assert.equal(messageRequests.length, 1);

  // Pin window toggle & history drawer search + project session switch.
  await page.locator('[data-qw-pin-btn="true"]').click();
  await page.waitForFunction(
    () => document.querySelector('[data-qw-pin-btn="true"]')?.getAttribute("aria-pressed") === "true",
  );
  await page.locator('[data-qw-history-btn="true"]').click();
  await page.getByRole("tab", { name: /Project Chats/ }).click();
  const search = page.getByRole("searchbox", { name: "Search conversations" })
    .or(page.getByRole("textbox", { name: "Search conversations" }));
  const searchResponse = page.waitForResponse((response) => {
    const responseUrl = new URL(response.url());
    return responseUrl.pathname === "/api/sessions" && responseUrl.searchParams.get("q") === "AGY";
  });
  await search.fill("AGY");
  assert.equal((await searchResponse).status(), 200);
  await page.getByRole("button", { name: /AGY test task/ }).click();

  await message.fill("Please run the tests for this task.");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await page.waitForFunction(() => {
    const textarea = document.querySelector(".quick-compose__editor textarea");
    return textarea instanceof HTMLTextAreaElement && textarea.value === "";
  });
  assert.equal(messageRequests.length, 2);
  assert.ok(searchTerms.includes("agy"));

  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      true,
      `quick window should not overflow at ${width}px`,
    );
  }
  assert.deepEqual(errors, []);
  await context.close();
  console.log("Quick Window smoke passed: temporary mode, compact->expanded resize, fail-closed capability, slash guard, pin, history search, and 1440px/390px layouts.");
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
