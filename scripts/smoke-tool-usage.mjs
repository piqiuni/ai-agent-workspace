import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { copyFile, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

const snapshotDir =
  process.env.SMOKE_SNAPSHOT_DIR || path.join(process.cwd(), "smoke-artifacts", "tool-usage");
const sourceRollout =
  process.env.TOOL_USAGE_ROLLOUT ||
  path.join(
    os.homedir(),
    ".codex",
    "sessions",
    "2026",
    "11",
    "27",
    "rollout-2026-11-27T11-19-58-01a21b04-5502-7312-977e-bc112fa48624.jsonl",
  );
const tempBase = await realpath(os.tmpdir());
const temp = await mkdtemp(path.join(tempBase, "agent-workspace-tool-usage-"));
const children = [];
let browser;
let fixtureServer;

async function freePort() {
  const server = createTcpServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function ready(url, child) {
  for (let attempt = 0; attempt < 200 && child.exitCode === null; attempt++) {
    const response = await fetch(url, { signal: AbortSignal.timeout(1_000) }).catch(() => null);
    if (response?.ok) return;
    await delay(100);
  }
  throw new Error(`Hub did not start: ${url}`);
}

function session(hostId) {
  const now = Date.now();
  return {
    id: "session-tool-usage",
    hostId,
    title: "工具使用情况",
    cwd: "C:/Projects",
    nativeProjectId: null,
    projectId: null,
    source: null,
    updatedAt: now,
    createdAt: now - 60_000,
    status: "idle",
    model: "fixture-model",
    reasoningEffort: null,
    preview: "tool usage fixture",
    liveOwner: null,
    ownership: "hub-owned",
    provider: "codex",
    nativeId: "session-tool-usage",
  };
}

async function buildFixture() {
  assert.ok(fs.existsSync(sourceRollout), `rollout not found: ${sourceRollout}`);
  const copy = path.join(temp, "rollout-copy.jsonl");
  await copyFile(sourceRollout, copy);
  const lines = fs.readFileSync(copy, "utf8").split(/\r?\n/).slice(0, 8_000);
  const { scanRollout } = await import("../server/dist/rollout.js");
  const snapshot = scanRollout(lines.join("\n"), "fixture-host", "C:/Projects", 2_000);
  const toolTypes = [
    "functionCall",
    "customToolCall",
    "webSearchCall",
    "toolSearchCall",
  ];
  const cleanTurns = snapshot.turns.filter(
    (turn) =>
      !turn.items.some((item) => /Output$/.test(item.type)) &&
      turn.items.some((item) => item.tool),
  );
  assert.ok(cleanTurns.length > 0, "real rollout fixture contained no clean tool turns");

  const required = new Map();
  const selectedTurns = [];
  const requirements = [
    { type: "functionCall", command: true },
    { type: "customToolCall", command: false },
    { type: "webSearchCall", command: false },
    { type: "toolSearchCall", command: false },
  ];
  for (const requirement of requirements) {
    const candidate = cleanTurns
      .filter((turn) =>
        turn.items.some(
          (item) =>
            item.type === requirement.type &&
            (!requirement.command || (item.tool?.command ?? "").trim().length > 0),
        ),
      )
      .sort(
        (left, right) =>
          left.items.filter((item) => item.tool).length -
          right.items.filter((item) => item.tool).length,
      )[0];
    assert.ok(candidate, `real rollout fixture is missing ${requirement.type}`);
    const kept = required.get(candidate.id) ?? new Set();
    const item = candidate.items.find(
      (entry) =>
        entry.type === requirement.type &&
        (!requirement.command || (entry.tool?.command ?? "").trim().length > 0),
    );
    assert.ok(item);
    kept.add(item.id);
    required.set(candidate.id, kept);
    if (!selectedTurns.includes(candidate)) selectedTurns.push(candidate);
  }

  const turns = selectedTurns
    .sort((left, right) => (left.startedAt ?? 0) - (right.startedAt ?? 0))
    .map((turn) => {
      const prioritized = required.get(turn.id) ?? new Set();
      let messages = 0;
      let toolCards = 0;
      const items = turn.items.filter((item) => {
        if (item.type === "userMessage" || item.type === "agentMessage") {
          messages += 1;
          return messages <= 3;
        }
        if (!item.tool || /Output$/.test(item.type)) return false;
        if (prioritized.has(item.id)) return true;
        toolCards += 1;
        return toolCards <= 8;
      });
      return {
        id: turn.id,
        status: "completed",
        startedAt: turn.startedAt,
        completedAt: turn.completedAt,
        items,
      };
    });
  const tools = turns.flatMap((turn) =>
    turn.items.filter((item) => item.tool && !/Output$/.test(item.type)),
  );
  const cardTypes = new Set([
    "functionCall",
    "customToolCall",
    "webSearchCall",
    "toolSearchCall",
    "mcpToolCall",
  ]);
  for (const type of toolTypes) {
    assert.ok(tools.some((item) => item.type === type), `fixture is missing ${type}`);
  }
  assert.ok(
    tools.some((item) => item.type === "functionCall" && item.tool?.command),
    "fixture is missing a shell command",
  );
  return {
    turns,
    toolCount: tools.filter((item) => cardTypes.has(item.type)).length,
    counts: Object.fromEntries(
      toolTypes.map((type) => [type, tools.filter((item) => item.type === type).length]),
    ),
  };
}

async function snapshot(page, name) {
  await mkdir(snapshotDir, { recursive: true });
  await page.screenshot({ path: path.join(snapshotDir, `${name}.png`), fullPage: true });
}

try {
  const fixture = await buildFixture();
  const hubPort = await freePort();
  const fixturePort = await freePort();
  const url = `http://127.0.0.1:${hubPort}`;
  const username = "tool-usage-smoke";
  const password = randomBytes(24).toString("hex");
  const hub = spawn(process.execPath, ["server/dist/index.js"], {
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(hubPort),
      CODEX_HUB_DATA: temp,
      CODEX_HUB_ADMIN_USER: username,
      CODEX_HUB_ADMIN_PASSWORD: password,
      CODEX_HUB_SECRET: randomBytes(32).toString("hex"),
    },
    stdio: ["ignore", "inherit", "inherit"],
    windowsHide: true,
  });
  children.push(hub);
  await ready(`${url}/api/health`, hub);

  fixtureServer = createHttpServer((request, response) => {
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "access-control-allow-origin": "*",
    });
    const sessionRow = session("fixture-host");
    response.write(
      `event: snapshot\ndata: ${JSON.stringify({ session: sessionRow, turns: fixture.turns })}\n\n`,
    );
    const keepAlive = setInterval(() => {
      try {
        response.write(": keep-alive\n\n");
      } catch {
        /* closed */
      }
    }, 2_000);
    request.on("close", () => clearInterval(keepAlive));
  });
  fixtureServer.listen(fixturePort, "127.0.0.1");
  await once(fixtureServer, "listening");

  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || "msedge" });
  const setup = await browser.newContext();
  const login = await setup.request.post(`${url}/api/auth/login`, {
    data: { username, password },
  });
  assert.ok(login.ok(), `login: ${login.status()}`);
  const me = await setup.request.get(`${url}/api/me`);
  assert.ok(me.ok(), `me: ${me.status()}`);
  const userId = (await me.json()).user.id;
  const hostResponse = await setup.request.post(`${url}/api/hosts`, {
    data: { name: "Tool usage fixture", kind: "ws", wsUrl: "ws://127.0.0.1:9" },
  });
  assert.ok(hostResponse.ok(), `host: ${hostResponse.status()}`);
  const hostId = (await hostResponse.json()).host.id;
  const storageState = await setup.storageState();

  const context = await browser.newContext({
    storageState,
    viewport: { width: 1440, height: 900 },
  });
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));

  const row = session(hostId);
  await page.route("**/api/sessions*", async (route) => {
    const requestUrl = new URL(route.request().url());
    if (route.request().method() !== "GET" || requestUrl.pathname !== "/api/sessions") {
      await route.fallback();
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ sessions: [row], warnings: [] }),
    });
  });
  await page.route("**/api/hosts/*/sessions", async (route) => {
    if (route.request().method() !== "GET") {
      await route.fallback();
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ sessions: [row], warnings: [] }),
    });
  });
  await page.route("**/api/hosts/*/sessions/*/stream", async (route) => {
    const requestUrl = new URL(route.request().url());
    const sessionId = decodeURIComponent(requestUrl.pathname.split("/")[5] ?? "");
    await route.continue({
      url: `http://127.0.0.1:${fixturePort}/stream?session=${encodeURIComponent(sessionId)}`,
    });
  });

  await page.goto(url);
  await page.locator(".workspace-header").waitFor();
  if (process.env.SMOKE_DEBUG) {
    await delay(2_000);
    await snapshot(page, "debug-before-session");
    console.log(await page.locator("body").innerText());
  }
  const rail = page.locator(".rail:not(.rail--drawer)");
  const searchInput = rail.locator('input[data-rail-search="true"]');
  await searchInput.fill("工具使用情况");
  await rail.locator('button.paseo-search-row[title="工具使用情况"]').click();
  await searchInput.fill("");
  await page.locator(".transcript-frame").waitFor();
  await page.locator(".tool-usage").first().waitFor();

  assert.equal(
    await page.locator(".tool-usage--output").count(),
    0,
    "paired tool outputs must not render as separate rows",
  );
  const renderedIds = await page.locator(".tool-usage").evaluateAll((nodes) =>
    nodes.map((node) => node.getAttribute("data-item-id")),
  );
  assert.equal(renderedIds.length, fixture.toolCount, "one card per tool call");
  assert.equal(new Set(renderedIds).size, renderedIds.length, "tool cards are unique");
  assert.ok(
    (await page.locator(".tool-usage").filter({ hasText: "运行了命令" }).count()) > 0,
    "a shell command card is visible",
  );
  assert.match(await page.locator(".turn-tools-fold").first().innerText(), /次工具调用/);

  const commandCard = page.locator(".tool-usage").filter({ hasText: "运行了命令" }).first();
  await commandCard.locator("summary").click();
  await commandCard.locator(".tool-output").waitFor();
  assert.match(await commandCard.innerText(), /退出码|exit /);
  const commandText = await commandCard.locator(".command-full").innerText();
  assert.ok(commandText.trim().length > 0, "expanded command is present");

  const overflowAt = async (label) => {
    const overflow = await page.evaluate(() => {
      const transcript = document.querySelector(".transcript-scroll");
      return {
        page: document.documentElement.scrollWidth > innerWidth + 1,
        transcript:
          transcript instanceof HTMLElement &&
          transcript.scrollWidth > transcript.clientWidth + 1,
        width: innerWidth,
        scrollWidth: document.documentElement.scrollWidth,
      };
    });
    assert.equal(overflow.page, false, `${label}: page overflow ${JSON.stringify(overflow)}`);
    assert.equal(overflow.transcript, false, `${label}: transcript overflow ${JSON.stringify(overflow)}`);
  };

  await overflowAt("desktop 1440");
  await snapshot(page, "tool-usage-1440-expanded");
  for (const label of ["自定义工具调用", "网页搜索", "工具搜索"]) {
    assert.ok(
      (await page.locator(".tool-usage").filter({ hasText: label }).count()) > 0,
      `${label} card is present`,
    );
  }
  const webCard = page.locator(".tool-usage").filter({ hasText: "网页搜索" }).first();
  await webCard.locator("summary").click();
  await webCard.evaluate((node) => node.scrollIntoView({ block: "center" }));
  await delay(300);
  await snapshot(page, "tool-usage-1440-tail");

  await page.setViewportSize({ width: 390, height: 844 });
  await delay(250);
  await overflowAt("mobile 390");
  await snapshot(page, "tool-usage-390-expanded");
  await webCard.evaluate((node) => node.scrollIntoView({ block: "center" }));
  await delay(300);
  await snapshot(page, "tool-usage-390-tail");

  const fold = page.locator(".turn-tools-fold").first();
  const cardsBeforeFold = await page.locator(".tool-usage").count();
  await fold.click();
  const cardsFolded = await page.locator(".tool-usage").count();
  assert.ok(cardsFolded < cardsBeforeFold, "tool grouping can collapse a turn");
  await fold.click();
  assert.equal(await page.locator(".tool-usage").count(), cardsBeforeFold);

  assert.deepEqual(errors, []);
  console.log(
    `Tool usage smoke passed: cards=${fixture.toolCount}, counts=${JSON.stringify(fixture.counts)}, source=${sourceRollout}`,
  );
} finally {
  await browser?.close();
  if (fixtureServer) {
    fixtureServer.closeAllConnections?.();
    await new Promise((resolve) => fixtureServer.close(resolve));
  }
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
  assert.match(path.basename(target), /^agent-workspace-tool-usage-/);
  await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
