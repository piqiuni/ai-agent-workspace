#!/usr/bin/env node
// Slow, opt-in benchmark. Seed generation and verification are outside UI latency windows.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";
import { DATASET_VERSION, canonicalItem, hashTree, taskTitle, treeDigest } from "./bench-pm-dataset.mjs";
import { bytesToMiB, createProcessSampler, isolatedGatewayEnvironment, summarizeLatency } from "./bench-wp12-gateway.mjs";

const repository = path.resolve(import.meta.dirname, "..");
const options = { rounds: 2, projects: 100, tasks: 100, cold: 5, refresh: 20, switch: 20,
  output: path.join(repository, ".artifacts", "pm-baseline.json") };
for (let i = 2; i < process.argv.length; i++) {
  const key = process.argv[i].replace(/^--/, "");
  if (!(key in options)) throw new Error(`Unknown option: ${key}`);
  const value = process.argv[++i];
  if (key === "output") options[key] = path.resolve(value);
  else {
    options[key] = Number(value);
    if (!Number.isInteger(options[key]) || options[key] < 1) throw new Error(`Invalid ${key}`);
  }
}
const channel = process.env.PLAYWRIGHT_CHANNEL || (process.platform === "win32" ? "msedge" : "chromium");
const sha256 = value => crypto.createHash("sha256").update(value).digest("hex");
function distribution(root) {
  return treeDigest(hashTree(root));
}
const report = {
  schemaVersion: 1, datasetVersion: DATASET_VERSION, measuredAt: new Date().toISOString(),
  sourceSha: execFileSync("git", ["rev-parse", "HEAD"], { cwd: repository, encoding: "utf8" }).trim(),
  harnessSha256: sha256(fs.readFileSync(import.meta.filename)),
  fixtureSha256: sha256(fs.readFileSync(path.join(import.meta.dirname, "bench-pm-dataset.mjs"))),
  seedSha256: sha256(fs.readFileSync(path.join(import.meta.dirname, "bench-pm-seed.mjs"))),
  samplerSha256: sha256(fs.readFileSync(path.join(import.meta.dirname, "bench-wp12-gateway.mjs"))),
  serverDistSha256: distribution(path.join(repository, "server/dist")),
  webDistSha256: distribution(path.join(repository, "web/dist")),
  environment: { node: process.version, platform: process.platform, release: os.release(),
    architecture: os.arch(), cpu: os.cpus()[0]?.model, logicalCpus: os.cpus().length,
    totalMemoryMiB: bytesToMiB(os.totalmem()), browserChannel: channel },
  contract: {
    cold: "Fresh browser context: page.goto through Plan navigation and target overview task visible; Gateway already healthy.",
    incremental: "External single-card title write completed: explicit Refresh click through new title visible.",
    switch: "Project select action through target-specific overview title visible.",
    cache: "No OS file-cache flush. Fresh context per cold sample; later samples share browser/context and Gateway caches.",
    memory: "Separate Gateway/browser process-tree sampled RSS/Working Set and Windows Private Bytes, ~250ms plus sampler overhead; not continuous maxima.",
    network: "Real built UI and loopback Gateway; no PM API interception. Provider homes isolated; browser external requests blocked.",
    units: "Latency milliseconds; memory MiB. R-7 interpolated P50/P95. No UI budget inferred from ADR 0026.",
    seedExcludedFromLatency: true,
  },
  options: { ...options, output: path.basename(options.output) }, rounds: [],
};

async function allocatePort() {
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  // Chromium reserves several low ports; the OS ephemeral range avoids them.
  if (port <= 10_080) return allocatePort();
  return port;
}
async function ready(url, child) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline && child.exitCode === null) {
    const response = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1_000) }).catch(() => null);
    if (response?.ok) return;
    await delay(100);
  }
  throw new Error("Isolated Gateway did not become healthy");
}
async function stop(child) {
  if (!child || child.exitCode !== null) return;
  const exited = once(child, "exit");
  child.kill();
  await Promise.race([exited, delay(5_000)]);
  if (child.exitCode === null) {
    child.kill("SIGKILL");
    await exited;
  }
}
async function bounded(promise, label, timeout = 10_000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out`)), timeout);
    })]);
  } finally { clearTimeout(timer); }
}
function peak(samples) {
  assert.ok(samples.length, "At least one process-tree sample is required");
  return { samples: samples.length,
    rssMiB: bytesToMiB(Math.max(...samples.map(sample => sample.rss))),
    privateMiB: samples.every(sample => sample.private !== null)
      ? bytesToMiB(Math.max(...samples.map(sample => sample.private))) : null,
    processesMax: Math.max(...samples.map(sample => sample.count)) };
}
function sumRows(rows) {
  assert.ok(rows.length, "Process tree vanished during measurement");
  return { rss: rows.reduce((sum, row) => sum + row.rssBytes, 0),
    private: rows.every(row => Number.isFinite(row.privateBytes))
      ? rows.reduce((sum, row) => sum + row.privateBytes, 0) : null, count: rows.length };
}
async function runRound(round) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), `pm-ui-round-${round}-`));
  let gateway, server, browser, sampler, sampling, roundError;
  let samplingFinished = false;
  try {
  const sources = path.join(temporary, "sources");
  const data = path.join(temporary, "data");
  const home = path.join(temporary, "home");
  fs.mkdirSync(home, { recursive: true });
  const emptyBin = path.join(temporary, "empty-bin");
  fs.mkdirSync(emptyBin);
  const port = await allocatePort();
  const url = `http://127.0.0.1:${port}`;
  const env = { ...isolatedGatewayEnvironment(process.env,
    { port, dataDir: data, secret: crypto.randomBytes(32).toString("hex") }),
    PATH: emptyBin, Path: emptyBin, HOME: home, USERPROFILE: home, APPDATA: path.join(home, "AppData/Roaming"),
    LOCALAPPDATA: path.join(home, "AppData/Local"), CODEX_HOME: path.join(home, ".codex"),
    CLAUDE_CONFIG_DIR: path.join(home, ".claude"), GH_CONFIG_DIR: path.join(home, ".config/gh") };
  const seeded = execFileSync(process.execPath,
    ["scripts/bench-pm-seed.mjs", sources, String(options.projects), String(options.tasks)],
    { cwd: repository, env, encoding: "utf8", windowsHide: true, timeout: 120_000 });
  const { manifest, sourceDigest, fileCount, session } = JSON.parse(seeded);
  const before = hashTree(sources);
  assert.equal(treeDigest(before), sourceDigest);
  gateway = spawn(process.execPath, ["server/dist/index.js"],
    { cwd: repository, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let gatewayLog = "";
  for (const stream of [gateway.stdout, gateway.stderr]) stream.on("data",
    chunk => { gatewayLog = (gatewayLog + chunk.toString()).slice(-4_000); });
  const samplingGaps = [];
  const samplingStartedAt = performance.now();
  let samplingEndedAt;
  const gatewaySamples = [], browserSamples = [], errors = [];
  const latencies = { cold: [], incremental: [], switch: [] };
  const storageState = { cookies: [{ name: "ch_session", value: session,
    domain: "127.0.0.1", path: "/", httpOnly: true, secure: false, sameSite: "Lax" }],
    origins: [{ origin: url, localStorage: [{ name: "codex.prefs.locale", value: "en-US" }] }] };
  async function contextPage() {
    const context = await browser.newContext({ storageState, viewport: { width: 1440, height: 900 } });
    // Do not replace any response: restrict only non-loopback browser traffic.
    await context.route(address => address.hostname !== "127.0.0.1" && address.protocol !== "data:",
      route => route.abort("blockedbyclient"));
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    page.on("pageerror", error => errors.push(error.message));
    page.on("response", response => {
      if (response.url().includes("/pm/") && response.status() >= 400)
        errors.push(`${response.status()} ${new URL(response.url()).pathname}`);
    });
    return { context, page };
  }
  async function visible(page, title) {
    try {
      await page.getByTestId("plan-overview").getByText(title, { exact: true }).first().waitFor();
    } catch (error) {
      process.stderr.write(`Plan state: ${(await page.locator("body").innerText()).slice(-6000)}\nErrors: ${JSON.stringify(errors)}\n`);
      throw error;
    }
  }
  async function open(page, index) {
    await page.goto(url);
    await page.locator('[data-activity-id="plan"]').click();
    const select = page.locator(".plan-workbench__navigation select");
    await select.selectOption(manifest.projects[index].projectId);
    await visible(page, taskTitle(index, 0));
  }
  try {
    await ready(url, gateway);
    server = await chromium.launchServer({ channel, headless: true });
    browser = await chromium.connect(server.wsEndpoint());
    report.environment.browserVersion = browser.version();
    sampler = createProcessSampler();
    sampling = (async () => {
      while (!samplingFinished) {
        gatewaySamples.push(sumRows(await bounded(sampler.query([{ pid: gateway.pid }]), "Gateway process sampling")));
        browserSamples.push(sumRows(await bounded(sampler.query([{ pid: server.process().pid }]), "Browser process sampling")));
        await delay(250);
      }
    })().catch(error => {
      samplingGaps.push({ elapsedMs: Math.round(performance.now() - samplingStartedAt), message: error.message });
      process.stderr.write(`Round ${round} sampling gap: ${error.message}\n`);
    }).finally(() => { samplingEndedAt = performance.now(); });
    for (let i = 0; i < options.cold; i++) {
      process.stderr.write(`Round ${round} cold ${i + 1}/${options.cold}\n`);
      const { context, page } = await contextPage();
      const start = performance.now();
      await open(page, i % options.projects);
      latencies.cold.push(performance.now() - start);
      await context.close();
    }
    const { context, page } = await contextPage();
    await open(page, 0);
    const file = path.join(sources, manifest.projects[0].directory, ".sovrel/issues/001-task.md");
    const original = fs.readFileSync(file);
    process.stderr.write(`Round ${round} incremental refresh (${options.refresh} samples)\n`);
    for (let i = 0; i < options.refresh; i++) {
      const title = `${taskTitle(0, 0)} revision ${i + 1}`;
      const edited = original.toString("utf8").replaceAll(taskTitle(0, 0), title);
      fs.writeFileSync(file, edited);
      const start = performance.now();
      await page.locator(".plan-workbench__navigation").getByRole("button", { name: "Refresh", exact: true }).click();
      await visible(page, title);
      latencies.incremental.push(performance.now() - start);
    }
    // Explicit fixture rollback is outside latency and requires the exact current receipt.
    const lastTitle = `${taskTitle(0, 0)} revision ${options.refresh}`;
    assert.equal(fs.readFileSync(file, "utf8"), original.toString("utf8").replaceAll(taskTitle(0, 0), lastTitle));
    fs.writeFileSync(file, original);
    await page.locator(".plan-workbench__navigation").getByRole("button", { name: "Refresh", exact: true }).click();
    await visible(page, taskTitle(0, 0));
    assert.ok(options.projects > 1, "Project switch requires at least two projects");
    process.stderr.write(`Round ${round} project switch (${options.switch} samples)\n`);
    for (let i = 0; i < options.switch; i++) {
      const index = (i + 1) % options.projects;
      const start = performance.now();
      await page.locator(".plan-workbench__navigation select")
        .selectOption(manifest.projects[index].projectId);
      await visible(page, taskTitle(index, 0));
      latencies.switch.push(performance.now() - start);
    }
    await context.close();
    process.stderr.write(`Round ${round} source verification\n`);
    let verifiedTasks = 0;
    for (const project of manifest.projects) {
      const response = await fetch(`${url}/api/projects/${project.projectId}/pm/board`,
        { headers: { cookie: `ch_session=${session}` }, signal: AbortSignal.timeout(30_000) });
      assert.equal(response.status, 200, "Read-only full-dataset board verification");
      const { items } = await response.json();
      assert.deepEqual(items.map(item => canonicalItem(project.projectId, item.ref)).sort(),
        [...project.refs].sort());
      verifiedTasks += items.length;
    }
    assert.deepEqual(errors, []);
    assert.deepEqual(hashTree(sources), before, "All source bytes must match after read/rebuild and explicit rollback");
    samplingFinished = true;
    await bounded(sampling, "Sampler completion", 15_000);
    assert.ok(gatewaySamples.length >= 2 && browserSamples.length >= 2,
      "Each process tree requires at least two valid samples");
    return { round, projects: options.projects, tasks: options.projects * options.tasks,
      fileCount, verifiedTasks, sourceDigest, finalSourceDigest: treeDigest(hashTree(sources)),
      identityDigest: sha256(JSON.stringify(manifest.projects.map(project => project.refs))),
      latencyMs: Object.fromEntries(Object.entries(latencies).map(([key, values]) => [key, summarizeLatency(values)])),
      memory: { gateway: peak(gatewaySamples), browser: peak(browserSamples),
        samplingGaps, samplingDurationMs: Math.round(samplingEndedAt - samplingStartedAt),
        roundDurationMs: Math.round(performance.now() - samplingStartedAt),
        completeCoverage: samplingGaps.length === 0 }, sourceBytesPreserved: true };
  } catch (error) {
    process.stderr.write(`Round ${round} failed: ${error.message}\n`);
    // Only isolated fixture logs; no secrets/session values are copied into artifacts.
    throw new Error(`Round ${round}: ${error.message}; Gateway tail: ${gatewayLog.replaceAll(session, "[session]")}`, { cause: error });
  }
  } catch (error) {
    roundError = error;
    throw error;
  } finally {
    samplingFinished = true;
    const cleanupErrors = [];
    for (const [label, cleanup] of [
      ["Sampler completion", () => bounded(sampling, "Sampler completion", 15_000)],
      ["Sampler close", () => bounded(sampler?.close(), "Sampler close")],
      ["Browser close", () => bounded(browser?.close(), "Browser close")],
      ["Browser server close", () => bounded(server?.close(), "Browser server close")],
      ["Gateway stop", () => bounded(stop(gateway), "Gateway stop", 15_000)],
    ]) {
      try { await cleanup(); }
      catch (error) {
        cleanupErrors.push(error);
        process.stderr.write(`${label} failed: ${error.message}\n`);
      }
    }
    const absolute = path.resolve(temporary);
    assert.ok(absolute.startsWith(path.resolve(os.tmpdir()) + path.sep) && path.basename(absolute).startsWith("pm-ui-round-"));
    try {
      fs.rmSync(absolute, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    } catch (error) {
      process.stderr.write(`Isolated fixture cleanup failed (${error.code}); retained ${absolute}\n`);
    }
    if (cleanupErrors.length) throw new AggregateError(
      [...(roundError ? [roundError] : []), ...cleanupErrors], "Benchmark cleanup failed");
  }
}

for (let i = 0; i < options.rounds; i++) {
  process.stderr.write(`PM benchmark round ${i + 1}/${options.rounds}: ${options.projects} projects, ${options.projects * options.tasks} tasks\n`);
  report.rounds.push(await runRound(i + 1));
}
assert.equal(new Set(report.rounds.map(round => round.sourceDigest)).size, 1);
assert.equal(new Set(report.rounds.map(round => round.identityDigest)).size, 1);
fs.mkdirSync(path.dirname(options.output), { recursive: true });
fs.writeFileSync(options.output, JSON.stringify(report, null, 2) + "\n");
process.stdout.write(JSON.stringify({ output: options.output, rounds: report.rounds }, null, 2) + "\n");
