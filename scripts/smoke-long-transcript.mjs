import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import os from "node:os";
import { createServer } from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

const requestedItems = Number(process.env.TRANSCRIPT_ITEMS || 1500);
assert.ok(Number.isSafeInteger(requestedItems) && requestedItems >= 300 &&
  requestedItems <= 100_000, "TRANSCRIPT_ITEMS must be an integer from 300 to 100000");
const ITEMS_PER_TURN = 20;
const TOTAL_TURNS = Math.ceil(requestedItems / ITEMS_PER_TURN);
const PAGE_ROWS = 80;
const WINDOW_ROWS = PAGE_ROWS * 2;
const IMAGE = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
const children = [];
let browser;

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
async function builtAssetHashes(directory = "web/dist") {
  const entries = await readdir(directory, { withFileTypes: true });
  const hashes = {};
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const filename = path.join(directory, entry.name);
    if (entry.isDirectory()) Object.assign(hashes, await builtAssetHashes(filename));
    else hashes[filename.replaceAll("\\", "/")] = sha256(await readFile(filename));
  }
  return hashes;
}

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function start(entry, args) {
  const child = spawn(process.execPath, [entry, ...args], {
    cwd: process.cwd(),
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

function transcript() {
  return Array.from({ length: TOTAL_TURNS }, (_, turnIndex) => ({
    id: `turn-${turnIndex}`,
    status: "completed",
    startedAt: turnIndex * 1_000,
    completedAt: turnIndex * 1_000 + 900,
    items: Array.from({ length: Math.min(ITEMS_PER_TURN,
      requestedItems - turnIndex * ITEMS_PER_TURN) }, (_, itemIndex) => {
      const index = turnIndex * ITEMS_PER_TURN + itemIndex;
      const last = index === requestedItems - 1;
      if (turnIndex === 0 && itemIndex === 0) {
        return {
          id: `item-${index}`,
          type: "agentMessage",
          text: "Old image block",
          images: [{ kind: "image", url: IMAGE, name: "old.png" }],
        };
      }
      if (last) {
        return {
          id: `item-${index}`,
          type: "agentMessage",
          text: "New image block",
          images: [{ kind: "image", url: IMAGE, name: "new.png" }],
        };
      }
      if (index === requestedItems - 100) {
        return {
          id: `item-${index}`,
          type: "agentMessage",
          text: "Near-tail image block",
          images: [{ kind: "image", url: IMAGE, name: "near.png" }],
        };
      }
      return {
        id: `item-${index}`,
        type: index % 2 === 0 ? "userMessage" : "agentMessage",
        text: `Synthetic transcript row ${index + 1}`,
      };
    }),
  }));
}

try {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const preview = start(
    path.resolve("node_modules/vite/bin/vite.js"),
    [
      "preview",
      "--config",
      "web/vite.config.ts",
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--strictPort",
    ],
  );
  await ready(url, preview);

  browser = await chromium.launch({
    channel: process.env.PLAYWRIGHT_CHANNEL || (process.platform === "win32" ? "msedge" : "chrome"),
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));

  const host = {
    id: "host-1",
    name: "Long transcript fixture",
    kind: "local",
    status: "online",
    enabled: true,
    lastSeenAt: Date.now(),
    error: null,
    serverVersion: "fixture",
  };
  const session = {
    id: "long-session",
    nativeId: "long-session",
    title: "Long transcript fixture",
    hostId: host.id,
    hostName: host.name,
    identityKey: "codex:host-1:long-session",
    provider: "codex",
    status: "idle",
    cwd: "C:/Projects/fixture",
    updatedAt: Date.now(),
    createdAt: Date.now() - 60_000,
    model: "fixture",
    reasoningEffort: null,
    preview: "long transcript",
    liveOwner: null,
    ownership: "hub-owned",
  };
  const turns = transcript();
  const snapshot = `id: 1\nevent: snapshot\ndata: ${JSON.stringify({
    session,
    turns,
    usage: null,
  })}\n\n`;

  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (request.method() === "GET" && pathname === "/api/me") {
      return route.fulfill({
        json: { user: { id: "user-1", username: "smoke-user", role: "admin" } },
      });
    }
    if (request.method() === "GET" && pathname === "/api/hosts") {
      return route.fulfill({ json: { hosts: [host] } });
    }
    if (request.method() === "GET" && pathname === "/api/sessions") {
      return route.fulfill({ json: { sessions: [session], warnings: [] } });
    }
    if (request.method() === "GET" && pathname === "/api/projects") {
      return route.fulfill({ json: { projects: [] } });
    }
    if (request.method() === "GET" && pathname === "/api/workspaces") {
      return route.fulfill({ json: { workspaces: [] } });
    }
    if (request.method() === "GET" && pathname === `/api/hosts/${host.id}/projects`) {
      return route.fulfill({ json: { projects: [] } });
    }
    if (request.method() === "GET" && pathname === `/api/hosts/${host.id}/requests`) {
      return route.fulfill({ json: { requests: [] } });
    }
    if (request.method() === "GET" && pathname === "/api/providers") {
      return route.fulfill({
        json: {
          providers: [
            {
              hostId: host.id,
              provider: "codex",
              availability: "available",
              runtimeStatus: "online",
              version: "fixture",
              probe: null,
              capabilities: {
                discover: "supported",
                read: "supported",
                stream: "supported",
                send: "supported",
                interrupt: "supported",
                approval: "supported",
                fork: "unsupported",
                slash: "unsupported",
                mention: "unsupported",
                terminal: "unsupported",
              },
            },
          ],
        },
      });
    }
    if (
      request.method() === "GET" &&
      pathname === `/api/hosts/${host.id}/sessions/${session.id}/stream`
    ) {
      return route.fulfill({
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8" },
        body: snapshot,
      });
    }
    if (
      request.method() === "GET" &&
      pathname === `/api/hosts/${host.id}/sessions/${session.id}`
    ) {
      return route.fulfill({ json: { session, turns, nextCursor: null, usage: null } });
    }
    if (request.method() === "GET" && pathname === `/api/hosts/${host.id}/sessions`) {
      return route.fulfill({ json: { sessions: [session], nextCursor: null } });
    }
    return route.fulfill({
      status: 404,
      json: { error: { message: `Unexpected fixture request: ${pathname}` } },
    });
  });

  const navigationStarted = performance.now();
  await page.goto(url);
  await page.locator(".rail").waitFor();
  const searchInput = page.locator('input[data-rail-search="true"]');
  await searchInput.fill(session.title);
  await page.locator(`button.paseo-search-row[title="${session.title}"]`).click();
  await searchInput.fill("");
  await page.locator(".transcript-scroll").waitFor();
  await page.waitForFunction(
    (expected) =>
      document.querySelectorAll("[data-transcript-item]").length >= expected &&
      document.querySelectorAll("[data-transcript-item]").length <= expected,
    WINDOW_ROWS,
  );
  const navigationToWindowMs = performance.now() - navigationStarted;

  const initial = await page.evaluate(() => {
    const rows = document.querySelectorAll("[data-transcript-item]").length;
    const nodes = document.querySelectorAll("*").length;
    const transcriptNodes = document.querySelector(".transcript-scroll")
      ?.querySelectorAll("*").length ?? 0;
    const images = [...document.querySelectorAll("img.media-image")];
    return {
      rows,
      nodes,
      transcriptNodes,
      mediaCards: document.querySelectorAll(".media-card").length,
      tailText: [...document.querySelectorAll("[data-transcript-item]")]
        .slice(-2)
        .map((node) => node.textContent),
      images: images.map((image) => ({
        loading: image.getAttribute("loading"),
        decoding: image.getAttribute("decoding"),
      })),
    };
  });
  assert.equal(initial.rows, WINDOW_ROWS);
  assert.ok(initial.transcriptNodes > 0 && initial.transcriptNodes < WINDOW_ROWS * 20,
    `initial transcript DOM too large: ${initial.transcriptNodes} (page: ${initial.nodes})`);
  assert.ok(initial.images.length > 0, "latest media should be mounted");
  assert.ok(initial.images.every((image) => image.decoding === "async"));
  assert.ok(initial.images.some((image) => image.loading === "eager"));
  assert.ok(initial.images.some((image) => image.loading === "lazy"));

  const loadOlder = page.locator(".transcript-window-bar--older .transcript-history-btn--primary");
  // Scroll and click in one task so automatic paging cannot consume the same
  // history request before the manual button is exercised.
  const { anchorId, anchorBefore } = await page.evaluate(() => {
    const node = document.querySelector(".transcript-scroll");
    node.scrollTop = 0;
    const row = node.querySelector("[data-transcript-item]");
    const result = { anchorId: row.getAttribute("data-transcript-item"),
      anchorBefore: { y: row.getBoundingClientRect().y } };
    node.querySelector(".transcript-window-bar--older .transcript-history-btn--primary").click();
    return result;
  });
  const anchor = page.locator(`[data-transcript-item="${anchorId}"]`);
  await page.evaluate(() => new Promise(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const anchorAfter = await anchor.boundingBox();
  assert.ok(anchorBefore && anchorAfter);
  assert.ok(
    Math.abs(anchorAfter.y - anchorBefore.y) <= 2,
    `scroll anchor moved by ${anchorAfter.y - anchorBefore.y}px`,
  );
  assert.equal(
    (await page.evaluate(() => document.querySelectorAll("[data-transcript-item]").length)) <=
      WINDOW_ROWS,
    true,
  );

  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      true,
      `long transcript should not overflow at ${width}px`,
    );
    assert.equal(
      await page.evaluate(() => {
        const frame = document.querySelector(".transcript-frame");
        return frame ? frame.scrollWidth <= frame.clientWidth + 1 : false;
      }),
      true,
      `transcript frame should not overflow at ${width}px`,
    );
  }

  await loadOlder.click();
  await page.waitForFunction(
    (expected) =>
      document.querySelectorAll("[data-transcript-item]").length >= expected &&
      document.querySelectorAll("[data-transcript-item]").length <= expected,
    WINDOW_ROWS,
  );

  assert.deepEqual(errors, []);
  const heap = await page.evaluate(() => {
    const memory = performance.memory;
    return memory ? { usedJSHeapSize: memory.usedJSHeapSize,
      totalJSHeapSize: memory.totalJSHeapSize } : null;
  });
  if (process.env.TRANSCRIPT_REPORT) {
    const reportPath = path.resolve(process.env.TRANSCRIPT_REPORT);
    await mkdir(path.dirname(reportPath), { recursive: true });
    await writeFile(reportPath, JSON.stringify({
      recordedAt: new Date().toISOString(),
      sourceCommit: process.env.ACCEPTANCE_COMMIT || null,
      harnessSha256: sha256(await readFile(new URL(import.meta.url))),
      builtAssetsSha256: await builtAssetHashes(),
      node: process.version, browser: browser.version(), platform: process.platform,
      osRelease: os.release(), cpu: os.cpus()[0]?.model, totalMemory: os.totalmem(),
      items: requestedItems, turns: TOTAL_TURNS, samples: 1,
      measurement: "Navigation through first bounded transcript window; fixture generation excluded",
      navigationToWindowMs, heap, initial, errors,
      limitations: ["Synthetic HTTP/SSE fixture", "One sample; no P50/P95 claim",
        "Browser JS heap excludes renderer and server process memory"],
    }, null, 2) + "\n");
  }
  console.log(
    `Long transcript smoke passed: ${requestedItems} blocks, ` +
      `${initial.rows} initial rows, ${initial.nodes} initial DOM nodes, ` +
      "stable scroll anchor, lazy/eager media, 1440px and 390px layouts.",
  );
  await context.close();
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
}
