import crypto from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";
import {
  aggregateScenarioSamples,
  assertSafeAttachTarget,
  classifyDesktopProcess,
  evaluateResourceBudgets,
  parseBaselineCliArgs,
  sampleSqliteDbStats,
  sanitizeBaselineReport,
} from "./measure-resource-baseline-lib.mjs";

const repo = path.resolve(import.meta.dirname, "..");
const cli = parseBaselineCliArgs(process.argv.slice(2));
const edgePath =
  process.env.BASELINE_EDGE_PATH ||
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const threadTitle = "Resource baseline conversation";
const transcriptText = "Fixture response: no model was called.";
const fixturePath = path.join(repo, "scripts", "fixtures", "resource-baseline-app-server.mjs");
const hubEntry = path.join(repo, "server", "dist", "index.js");
const agentEntry = path.join(repo, "agent", "codex-hub-agent.mjs");
const tempPrefix = path.join(os.tmpdir(), "ai-agent-workspace-baseline-");
const tempRoot = cli.mode === "synthetic" ? fs.mkdtempSync(tempPrefix) : null;
const children = [];
const agents = [];
const fixtures = [];
let browserServer;
let browser;

function safeEnvironment(extra = {}) {
  const keys = [
    "PATH", "PATHEXT", "SystemRoot", "WINDIR", "TEMP", "TMP",
    "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA",
    "ProgramFiles", "COMSPEC",
  ];
  return {
    ...Object.fromEntries(keys.flatMap((key) => (process.env[key] ? [[key, process.env[key]]] : []))),
    ...extra,
  };
}

function startNode(label, entry, env) {
  const child = spawn(process.execPath, [entry], {
    cwd: repo,
    env: safeEnvironment(env),
    stdio: "ignore",
    windowsHide: true,
  });
  child.label = label;
  child.on("error", (error) => { child.startupError = error; });
  children.push(child);
  return child;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("could not allocate a local port"));
        return;
      }
      const { port } = address;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

async function waitFor(description, predicate, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    for (const child of children) {
      if (child.startupError) throw child.startupError;
      if (child.exitCode !== null) throw new Error(`${child.label} exited with code ${child.exitCode}`);
    }
    try {
      const result = await predicate();
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    await delay(250);
  }
  throw new Error(`timed out waiting for ${description}${lastError ? `: ${lastError.message}` : ""}`);
}

async function jsonRequest(baseUrl, pathname, cookie, init = {}) {
  const response = await fetch(new URL(pathname, baseUrl), {
    ...init,
    headers: {
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...(cookie ? { cookie } : {}),
      ...init.headers,
    },
    body: init.body ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(10_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${pathname} returned HTTP ${response.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

async function createAgent(baseUrl, cookie, index) {
  const fixturePort = await freePort();
  const codeHome = path.join(tempRoot, `codex-home-${index}`);
  const agentDir = path.join(tempRoot, `agent-${index}`);
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(codeHome, { recursive: true });
  const fixture = startNode(`app-server-fixture-${index}`, fixturePath, {
    RESOURCE_BASELINE_FIXTURE_PORT: String(fixturePort),
    RESOURCE_BASELINE_CODEX_HOME: codeHome,
  });
  fixtures.push(fixture);
  await waitFor(`fixture app-server ${index}`, async () => {
    const response = await fetch(`http://127.0.0.1:${fixturePort}/readyz`, { signal: AbortSignal.timeout(1_000) });
    return response.ok;
  });
  const registered = await jsonRequest(baseUrl, "/api/agents", cookie, {
    method: "POST",
    headers: { "Idempotency-Key": crypto.randomUUID() },
    body: { name: `resource-baseline-${index}` },
  });
  const stateDir = path.join(agentDir, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, "config.json"),
    JSON.stringify({ hubUrl: baseUrl, token: registered.token, hosts: ["local"], basePort: fixturePort, agyHosts: [] }),
    { encoding: "utf8", mode: 0o600 },
  );
  const agent = startNode(`agent-${index}`, agentEntry, {
    CODEX_HUB_AGENT_DIR: stateDir,
    CODEX_HUB_AGENT_CODEX: path.join(tempRoot, "codex-not-configured.exe"),
    CODEX_HOME: codeHome,
  });
  agents.push(agent);
  const host = await waitFor(`agent ${index} host`, async () => {
    const response = await jsonRequest(baseUrl, "/api/hosts", cookie);
    return response.hosts?.find((entry) => entry.agentId === registered.agent.id && entry.status === "online");
  });
  const sessions = await jsonRequest(baseUrl, `/api/hosts/${encodeURIComponent(host.id)}/sessions?limit=10`, cookie);
  if (!sessions.sessions?.some((session) => session.title === threadTitle)) {
    throw new Error(`agent ${index} did not expose synthetic conversation`);
  }
  return { agent, fixture, hostId: host.id };
}

async function openSyntheticConversation(baseUrl, cookie) {
  if (!fs.existsSync(edgePath)) throw new Error(`Microsoft Edge was not found at ${edgePath}; set BASELINE_EDGE_PATH`);
  browserServer = await chromium.launchServer({
    headless: true,
    executablePath: edgePath,
    env: safeEnvironment(),
    args: ["--disable-background-networking", "--disable-component-update", "--no-first-run", "--no-default-browser-check"],
  });
  browser = await chromium.connect(browserServer.wsEndpoint());
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addCookies([{ name: "ch_session", value: cookie.slice("ch_session=".length), url: baseUrl }]);
  const page = await context.newPage();
  await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
  await page.locator(".rail").waitFor({ state: "visible", timeout: 20_000 });
  await page
    .locator(".paseo-session-row, .paseo-workspace__chevron, [data-unmanaged-toggle]")
    .first()
    .waitFor({ state: "visible", timeout: 20_000 });
  const row = page.getByText(threadTitle, { exact: true }).first();
  if (!(await row.isVisible().catch(() => false))) {
    const unmanagedToggle = page.locator("[data-unmanaged-toggle]").first();
    if (
      (await unmanagedToggle.isVisible().catch(() => false)) &&
      (await unmanagedToggle.getAttribute("aria-expanded")) !== "true"
    ) {
      await unmanagedToggle.click();
      await page
        .locator(".paseo-session-row, .paseo-workspace__chevron")
        .first()
        .waitFor({ state: "visible", timeout: 5_000 })
        .catch(() => {});
    }
    if (!(await row.isVisible().catch(() => false))) {
      const wsChevron = page.locator(".paseo-workspace__chevron").first();
      if (await wsChevron.isVisible().catch(() => false)) {
        await wsChevron.click();
      }
    }
  }
  await row.waitFor({ state: "visible", timeout: 20_000 });
  await row.click();
  await page.getByText(transcriptText, { exact: false }).waitFor({ state: "visible", timeout: 20_000 });
  return browserServer.process().pid;
}

function sampleProcessGroups(groups) {
  const payload = Buffer.from(JSON.stringify(groups), "utf8").toString("base64");
  const command = `
    $raw = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${payload}'))
    $groups = @(ConvertFrom-Json -InputObject $raw)
    $all = @(Get-CimInstance Win32_Process)
    $processById = @{}
    foreach ($entry in $all) { $processById[[int]$entry.ProcessId] = $entry }
    $results = foreach ($group in $groups) {
      $ids = [System.Collections.Generic.HashSet[int]]::new()
      $startTimes = @{}
      foreach ($rootPid in $group.rootPids) {
        $rootPid = [int]$rootPid
        [void]$ids.Add($rootPid)
        try { $startTimes[$rootPid] = (Get-Process -Id $rootPid -ErrorAction Stop).StartTime.ToUniversalTime().Ticks } catch {}
      }
      $changed = $true
      while ($changed) {
        $changed = $false
        foreach ($process in $all) {
          $parentId = [int]$process.ParentProcessId
          $processId = [int]$process.ProcessId
          if ($ids.Contains($parentId) -and -not $ids.Contains($processId) -and [string]$process.Name -ne "conhost.exe") {
            try {
              $childStart = (Get-Process -Id $processId -ErrorAction Stop).StartTime.ToUniversalTime().Ticks
              if ($childStart -ge [long]$startTimes[$parentId]) {
                [void]$ids.Add($processId); $startTimes[$processId] = $childStart; $changed = $true
              }
            } catch {}
          }
        }
      }
      $rows = @(foreach ($id in $ids) {
        try {
          $p = Get-Process -Id $id -ErrorAction Stop
          $c = $processById[[int]$id]
          [pscustomobject]@{
            id = [int]$id; name = $p.ProcessName; parentProcessId = [int]$c.ParentProcessId
            workingSetBytes = [long]$p.WorkingSet64; privateBytes = [long]$p.PrivateMemorySize64
            pagedBytes = [long]$p.PagedMemorySize64
            cpuSeconds = [double]$p.TotalProcessorTime.TotalSeconds
            readBytes = [long]($c.ReadTransferCount ?? 0); writeBytes = [long]($c.WriteTransferCount ?? 0)
            commandLine = [string]($c.CommandLine ?? "")
          }
        } catch {}
      })
      [pscustomobject]@{
        name = [string]$group.name; processCount = $rows.Count
        workingSetBytes = [long](($rows | Measure-Object workingSetBytes -Sum).Sum)
        privateBytes = [long](($rows | Measure-Object privateBytes -Sum).Sum)
        pagedBytes = [long](($rows | Measure-Object pagedBytes -Sum).Sum)
        cpuSeconds = [double](($rows | Measure-Object cpuSeconds -Sum).Sum)
        readBytes = [long](($rows | Measure-Object readBytes -Sum).Sum)
        writeBytes = [long](($rows | Measure-Object writeBytes -Sum).Sum)
        processes = $rows
      }
    }
    [pscustomobject]@{ groups = @($results) } | ConvertTo-Json -Depth 6 -Compress
  `;
  const output = execFileSync("pwsh", ["-NoProfile", "-Command", command], {
    cwd: repo,
    encoding: "utf8",
    windowsHide: true,
    timeout: 20_000,
  });
  const parsed = JSON.parse(output.trim());
  const resultGroups = (Array.isArray(parsed.groups) ? parsed.groups : [parsed.groups]).map((g) => ({
    ...g,
    processes: (g.processes ?? []).map((p) => ({
      id: p.id,
      name: p.name,
      role: classifyDesktopProcess(p),
      workingSetBytes: p.workingSetBytes,
      privateBytes: p.privateBytes,
      pagedBytes: p.pagedBytes,
    })),
  }));
  const totals = resultGroups.reduce(
    (sum, g) => ({
      processCount: sum.processCount + g.processCount,
      workingSetBytes: sum.workingSetBytes + g.workingSetBytes,
      privateBytes: sum.privateBytes + g.privateBytes,
      pagedBytes: sum.pagedBytes + (g.pagedBytes ?? 0),
      cpuSeconds: sum.cpuSeconds + (g.cpuSeconds ?? 0),
      readBytes: sum.readBytes + (g.readBytes ?? 0),
      writeBytes: sum.writeBytes + (g.writeBytes ?? 0),
    }),
    { processCount: 0, workingSetBytes: 0, privateBytes: 0, pagedBytes: 0, cpuSeconds: 0, readBytes: 0, writeBytes: 0 },
  );
  return { sampledAt: Date.now(), totals, groups: resultGroups };
}

async function measureScenario(name, groups) {
  if (cli.warmupMs) await delay(cli.warmupMs);
  const samples = [];
  for (let index = 0; index < cli.samples; index += 1) {
    samples.push(sampleProcessGroups(groups));
    if (index + 1 < cli.samples) await delay(cli.intervalMs);
  }
  return aggregateScenarioSamples(name, samples);
}

const mib = (bytes) => Number((bytes / 1024 / 1024).toFixed(1));

function printResults(report) {
  console.log(`Mode: ${report.mode} | Phase: ${report.phase} | Node: ${report.runtime.node}`);
  console.log(`Sampling: ${cli.samples} samples, ${cli.intervalMs}ms apart, ${cli.warmupMs}ms warm-up; medians + delta CPU%.`);
  console.table(report.scenarios.map((r) => ({
    scenario: r.name,
    processes: r.totals.processCount,
    workingSetMiB: mib(r.totals.workingSetBytes),
    privateMiB: mib(r.totals.privateBytes),
    cpuPct1Core: r.totals.cpuPercentSingleCore,
    ioReadKiB: Math.round(r.totals.readBytesDelta / 1024),
    ioWriteKiB: Math.round(r.totals.writeBytesDelta / 1024),
  })));
  if (report.db) {
    console.log("\nSQLite hub.db snapshot:");
    console.table([report.db]);
  }
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  child.kill();
  await Promise.race([new Promise((r) => child.once("exit", r)), delay(3_000)]);
}

async function cleanup() {
  if (browser) await browser.close().catch(() => {});
  if (browserServer) await browserServer.close().catch(() => {});
  for (const child of [...children].reverse()) await stopChild(child);
  if (tempRoot) {
    const resolvedRoot = path.resolve(tempRoot);
    if (!resolvedRoot.startsWith(path.resolve(tempPrefix))) throw new Error("refusing to clean unexpected temp path");
    fs.rmSync(resolvedRoot, { recursive: true, force: true });
  }
}

async function main() {
  let scenarios = [];
  let dbSnapshot = null;
  let hubRuntime = null;

  if (cli.mode === "tauri-attach") {
    if (!cli.pid || !Number.isInteger(cli.pid) || cli.pid <= 0) {
      throw new Error("--mode=tauri-attach requires a positive --pid=<pid>");
    }
    assertSafeAttachTarget({ dataDir: cli.dataDir, readOnlyAttach: cli.readOnlyAttach });
    scenarios = [await measureScenario(`tauri-attach (${cli.phase})`, [{ name: "desktop", rootPids: [cli.pid] }])];
    if (cli.dataDir) dbSnapshot = sampleSqliteDbStats(path.join(cli.dataDir, "hub.db"));
  } else {
    for (const file of [hubEntry, path.join(repo, "web", "dist", "index.html"), agentEntry]) {
      if (!fs.existsSync(file)) throw new Error(`missing ${file}; run npm run build first`);
    }
    const hubPort = await freePort();
    const baseUrl = `http://127.0.0.1:${hubPort}`;
    const username = "baselineadmin";
    const password = crypto.randomBytes(24).toString("base64url");
    const hubDataDir = path.join(tempRoot, "hub-data");
    const hub = startNode("hub", hubEntry, {
      PORT: String(hubPort),
      HOST: "127.0.0.1",
      CODEX_HUB_DATA: hubDataDir,
      CODEX_HUB_ADMIN_USER: username,
      CODEX_HUB_ADMIN_PASSWORD: password,
      CODEX_HUB_SECRET: crypto.randomBytes(32).toString("hex"),
    });
    await waitFor("Hub health", async () => (await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(1_000) })).ok);
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password }),
    });
    const cookie = loginRes.headers.getSetCookie().find((e) => e.startsWith("ch_session="))?.split(";")[0];
    if (!cookie) throw new Error("isolated Hub login failed");

    const idle = await measureScenario("Hub idle after isolated login", [{ name: "hub", rootPids: [hub.pid] }]);
    const firstAgent = await createAgent(baseUrl, cookie, 1);
    const browserPid = await openSyntheticConversation(baseUrl, cookie);
    const oneSession = await measureScenario("One synthetic conversation + one Agent", [
      { name: "hub", rootPids: [hub.pid] },
      { name: "edge", rootPids: [browserPid] },
      { name: "agent-1", rootPids: [firstAgent.agent.pid] },
      { name: "fixture-app-server-1", rootPids: [firstAgent.fixture.pid] },
    ]);
    scenarios = [idle, oneSession];
    try {
      const diag = await jsonRequest(baseUrl, "/api/diagnostics/runtime", cookie);
      hubRuntime = diag.runtime ?? null;
      dbSnapshot = diag.db ?? sampleSqliteDbStats(path.join(hubDataDir, "hub.db"));
    } catch {
      dbSnapshot = sampleSqliteDbStats(path.join(hubDataDir, "hub.db"));
    }
  }

  const rawReport = {
    generatedAt: new Date().toISOString(),
    mode: cli.mode,
    phase: cli.phase,
    runtime: { platform: os.type(), arch: os.arch(), node: process.version },
    scenarios,
    db: dbSnapshot,
    hubRuntime,
  };
  const report = sanitizeBaselineReport(rawReport, [
    tempRoot,
    cli.dataDir,
    process.env.USERPROFILE,
    process.env.LOCALAPPDATA,
    process.env.APPDATA,
    repo,
  ]);
  printResults(report);
  if (cli.jsonOut) {
    fs.mkdirSync(path.dirname(path.resolve(cli.jsonOut)), { recursive: true });
    fs.writeFileSync(cli.jsonOut, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
  if (cli.checkBudgets && cli.budgetFile) {
    const budgets = JSON.parse(fs.readFileSync(cli.budgetFile, "utf8"));
    const check = evaluateResourceBudgets(report, budgets);
    if (!check.ok) {
      console.error(`Budget violations:\n- ${check.violations.join("\n- ")}`);
      process.exitCode = 1;
    }
  }
}

try {
  await main();
} finally {
  await cleanup();
}
