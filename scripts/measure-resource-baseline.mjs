import crypto from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

const repo = path.resolve(import.meta.dirname, "..");
const edgePath =
  process.env.BASELINE_EDGE_PATH ||
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const sampleCount = Math.min(
  30,
  Math.max(3, Number(process.env.BASELINE_SAMPLE_COUNT || 8)),
);
const warmupMs = Math.min(
  60_000,
  Math.max(0, Number(process.env.BASELINE_WARMUP_MS || 8_000)),
);
const sampleIntervalMs = Math.min(
  5_000,
  Math.max(250, Number(process.env.BASELINE_SAMPLE_INTERVAL_MS || 1_000)),
);
const threadTitle = "Resource baseline conversation";
const transcriptText = "Fixture response: no model was called.";
const fixturePath = path.join(repo, "scripts", "fixtures", "resource-baseline-app-server.mjs");
const hubEntry = path.join(repo, "server", "dist", "index.js");
const agentEntry = path.join(repo, "agent", "codex-hub-agent.mjs");
const tempPrefix = path.join(os.tmpdir(), "ai-agent-workspace-baseline-");
const tempRoot = fs.mkdtempSync(tempPrefix);
const children = [];
const agents = [];
const fixtures = [];
let browserServer;
let browser;

function safeEnvironment(extra = {}) {
  const keys = [
    "PATH",
    "PATHEXT",
    "SystemRoot",
    "WINDIR",
    "TEMP",
    "TMP",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "APPDATA",
    "LOCALAPPDATA",
    "ProgramFiles",
    "COMSPEC",
  ];
  const environment = Object.fromEntries(
    keys.flatMap((key) => (process.env[key] ? [[key, process.env[key]]] : [])),
  );
  return { ...environment, ...extra };
}

function startNode(label, entry, env) {
  const child = spawn(process.execPath, [entry], {
    cwd: repo,
    env: safeEnvironment(env),
    stdio: "ignore",
    windowsHide: true,
  });
  child.label = label;
  child.on("error", (error) => {
    child.startupError = error;
  });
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
      if (child.exitCode !== null) {
        throw new Error(`${child.label} exited with code ${child.exitCode}`);
      }
    }
    try {
      const result = await predicate();
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    await delay(250);
  }
  throw new Error(
    `timed out waiting for ${description}${lastError ? `: ${lastError.message}` : ""}`,
  );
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
  let body;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = text;
  }
  if (!response.ok) {
    throw new Error(`${pathname} returned HTTP ${response.status}: ${text.slice(0, 300)}`);
  }
  return body;
}

async function createAgent(baseUrl, cookie, index) {
  const fixturePort = await freePort();
  const codeHome = path.join(tempRoot, `codex-home-${index}`);
  const agentDir = path.join(tempRoot, `agent-${index}`);
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(codeHome, { recursive: true });

  const fixture = startNode(
    `app-server-fixture-${index}`,
    fixturePath,
    {
      RESOURCE_BASELINE_FIXTURE_PORT: String(fixturePort),
      RESOURCE_BASELINE_CODEX_HOME: codeHome,
    },
  );
  fixtures.push(fixture);
  await waitFor(`fixture app-server ${index}`, async () => {
    const response = await fetch(`http://127.0.0.1:${fixturePort}/readyz`, {
      signal: AbortSignal.timeout(1_000),
    });
    return response.ok;
  });

  const registered = await jsonRequest(baseUrl, "/api/agents", cookie, {
    method: "POST",
    headers: { "Idempotency-Key": crypto.randomUUID() },
    body: { name: `resource-baseline-${index}` },
  });
  const token = registered.token;
  if (!token || !registered.agent?.id) throw new Error("Hub did not register a test agent");

  const stateDir = path.join(agentDir, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, "config.json"),
    JSON.stringify({
      hubUrl: baseUrl,
      token,
      hosts: ["local"],
      basePort: fixturePort,
      agyHosts: [],
    }),
    { encoding: "utf8", mode: 0o600 },
  );
  const agent = startNode(`agent-${index}`, agentEntry, {
    CODEX_HUB_AGENT_DIR: stateDir,
    CODEX_HUB_AGENT_CODEX: path.join(tempRoot, "codex-not-configured.exe"),
    CODEX_HOME: codeHome,
  });
  agents.push(agent);

  const host = await waitFor(`agent ${index} to register its host`, async () => {
    const response = await jsonRequest(baseUrl, "/api/hosts", cookie);
    return response.hosts?.find(
      (entry) => entry.agentId === registered.agent.id && entry.status === "online",
    );
  });
  const sessions = await jsonRequest(
    baseUrl,
    `/api/hosts/${encodeURIComponent(host.id)}/sessions?limit=10`,
    cookie,
  );
  if (!sessions.sessions?.some((session) => session.title === threadTitle)) {
    throw new Error(`agent ${index} did not expose the synthetic conversation`);
  }
  return { agent, fixture, hostId: host.id };
}

async function openSyntheticConversation(baseUrl, cookie) {
  if (!fs.existsSync(edgePath)) {
    throw new Error(`Microsoft Edge was not found at ${edgePath}; set BASELINE_EDGE_PATH`);
  }
  browserServer = await chromium.launchServer({
    headless: true,
    executablePath: edgePath,
    env: safeEnvironment(),
    args: [
      "--disable-background-networking",
      "--disable-component-update",
      "--no-first-run",
      "--no-default-browser-check",
    ],
  });
  browser = await chromium.connect(browserServer.wsEndpoint());
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const cookieValue = cookie.slice("ch_session=".length);
  await context.addCookies([{ name: "ch_session", value: cookieValue, url: baseUrl }]);
  const page = await context.newPage();
  await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
  const row = page.getByText(threadTitle, { exact: true }).first();
  await row.waitFor({ state: "visible", timeout: 20_000 });
  await row.click();
  await page.getByText(transcriptText, { exact: false }).waitFor({
    state: "visible",
    timeout: 20_000,
  });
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
        try {
          $startTimes[$rootPid] = (Get-Process -Id $rootPid -ErrorAction Stop).StartTime.ToUniversalTime().Ticks
        } catch {}
      }
      $changed = $true
      while ($changed) {
        $changed = $false
        foreach ($process in $all) {
          $parentId = [int]$process.ParentProcessId
          $processId = [int]$process.ProcessId
          if ($ids.Contains($parentId) -and -not $ids.Contains($processId) -and
              [string]$process.Name -ne "conhost.exe") {
            try {
              $childStart = (Get-Process -Id $processId -ErrorAction Stop).StartTime.ToUniversalTime().Ticks
              if ($childStart -ge [long]$startTimes[$parentId]) {
                [void]$ids.Add($processId)
                $startTimes[$processId] = $childStart
                $changed = $true
              }
            } catch {}
          }
        }
      }
      $rows = @(
        foreach ($id in $ids) {
          try {
            $process = Get-Process -Id $id -ErrorAction Stop
            $cimProcess = $processById[[int]$id]
            [pscustomobject]@{
              id = [int]$id
              name = $process.ProcessName
              parentProcessId = [int]$cimProcess.ParentProcessId
              workingSetBytes = [long]$process.WorkingSet64
              privateBytes = [long]$process.PrivateMemorySize64
            }
          } catch {}
        }
      )
      [pscustomobject]@{
        name = [string]$group.name
        processCount = $rows.Count
        workingSetBytes = [long](($rows | Measure-Object workingSetBytes -Sum).Sum)
        privateBytes = [long](($rows | Measure-Object privateBytes -Sum).Sum)
        processes = $rows
      }
    }
    [pscustomobject]@{ groups = @($results) } | ConvertTo-Json -Depth 6 -Compress
  `;
  const output = execFileSync("pwsh", ["-NoProfile", "-Command", command], {
    cwd: repo,
    encoding: "utf8",
    windowsHide: true,
    timeout: 15_000,
  });
  const result = JSON.parse(output.trim());
  const resultGroups = Array.isArray(result.groups) ? result.groups : [result.groups];
  const totals = resultGroups.reduce(
    (sum, group) => ({
      processCount: sum.processCount + group.processCount,
      workingSetBytes: sum.workingSetBytes + group.workingSetBytes,
      privateBytes: sum.privateBytes + group.privateBytes,
    }),
    { processCount: 0, workingSetBytes: 0, privateBytes: 0 },
  );
  return { totals, groups: resultGroups };
}

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[middle - 1] + sorted[middle]) / 2
    : sorted[middle];
}

function mode(values) {
  const counts = new Map();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts.entries()].sort(
    ([leftValue, leftCount], [rightValue, rightCount]) =>
      rightCount - leftCount || leftValue - rightValue,
  )[0][0];
}

async function measureScenario(name, groups) {
  if (warmupMs) await delay(warmupMs);
  const samples = [];
  for (let index = 0; index < sampleCount; index += 1) {
    samples.push(sampleProcessGroups(groups));
    if (index + 1 < sampleCount) await delay(sampleIntervalMs);
  }

  const totals = {
    processCount: mode(samples.map((sample) => sample.totals.processCount)),
    workingSetBytes: median(samples.map((sample) => sample.totals.workingSetBytes)),
    privateBytes: median(samples.map((sample) => sample.totals.privateBytes)),
  };
  const groupNames = [...new Set(samples.flatMap((sample) => sample.groups.map((group) => group.name)))];
  const breakdown = groupNames.map((groupName) => {
    const rows = samples.flatMap((sample) =>
      sample.groups.filter((group) => group.name === groupName),
    );
    return {
      name: groupName,
      processCount: mode(rows.map((group) => group.processCount)),
      workingSetBytes: median(rows.map((group) => group.workingSetBytes)),
      privateBytes: median(rows.map((group) => group.privateBytes)),
      processNames: [...new Set(rows.flatMap((group) => group.processes.map((process) => process.name)))]
        .sort()
        .map((processName) => ({
          name: processName,
          count: median(
            rows.map(
              (group) => group.processes.filter((process) => process.name === processName).length,
            ),
          ),
        })),
    };
  });

  return { name, samples: sampleCount, totals, breakdown };
}

function mib(bytes) {
  return Number((bytes / 1024 / 1024).toFixed(1));
}

function printResults(results) {
  const rows = results.map((result) => ({
    scenario: result.name,
    processes: result.totals.processCount,
    workingSetMiB: mib(result.totals.workingSetBytes),
    privateMiB: mib(result.totals.privateBytes),
  }));
  console.log(`Host: ${os.type()} ${os.release()} (${os.arch()})`);
  console.log(
    `Hardware: ${os.cpus().length} logical processors; ${(os.totalmem() / 1024 ** 3).toFixed(2)} GiB visible RAM; ${os.cpus()[0]?.model ?? "CPU model unavailable"}`,
  );
  console.log(`Node: ${process.version}; Edge: ${path.basename(edgePath)}`);
  console.log(
    `Sampling: ${sampleCount} samples, ${sampleIntervalMs}ms apart, ${warmupMs}ms warm-up; values are medians.`,
  );
  console.table(rows);
  for (const result of results) {
    console.log(`\n${result.name} process groups:`);
    console.table(
      result.breakdown.map((group) => ({
        group: group.name,
        processes: group.processCount,
        workingSetMiB: mib(group.workingSetBytes),
        privateMiB: mib(group.privateBytes),
      processNames: group.processNames.map((process) => `${process.name}:${process.count}`).join(", "),
      })),
    );
  }
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  child.kill();
  await Promise.race([
    new Promise((resolve) => child.once("exit", resolve)),
    delay(3_000),
  ]);
}

async function cleanup() {
  if (browser) await browser.close().catch(() => {});
  if (browserServer) await browserServer.close().catch(() => {});
  for (const child of [...children].reverse()) await stopChild(child);

  const resolvedRoot = path.resolve(tempRoot);
  if (!resolvedRoot.startsWith(path.resolve(tempPrefix))) {
    throw new Error("refusing to clean an unexpected temporary path");
  }
  fs.rmSync(resolvedRoot, { recursive: true, force: true });
}

async function main() {
  for (const file of [hubEntry, path.join(repo, "web", "dist", "index.html"), agentEntry]) {
    if (!fs.existsSync(file)) throw new Error(`missing ${file}; run npm run build first`);
  }

  const hubPort = await freePort();
  const baseUrl = `http://127.0.0.1:${hubPort}`;
  const username = "baselineadmin";
  const password = crypto.randomBytes(24).toString("base64url");
  const hub = startNode("hub", hubEntry, {
    PORT: String(hubPort),
    HOST: "127.0.0.1",
    CODEX_HUB_DATA: path.join(tempRoot, "hub-data"),
    CODEX_HUB_ADMIN_USER: username,
    CODEX_HUB_ADMIN_PASSWORD: password,
    CODEX_HUB_SECRET: crypto.randomBytes(32).toString("hex"),
  });

  await waitFor("Hub health", async () => {
    const response = await fetch(`${baseUrl}/api/health`, {
      signal: AbortSignal.timeout(1_000),
    });
    return response.ok;
  });
  const loginResponse = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  if (!loginResponse.ok) throw new Error(`isolated Hub login failed: ${loginResponse.status}`);
  const cookieHeader = loginResponse.headers
    .getSetCookie()
    .find((entry) => entry.startsWith("ch_session="));
  if (!cookieHeader) throw new Error("isolated Hub did not issue a session cookie");
  const cookie = cookieHeader.split(";")[0];

  const idle = await measureScenario("Hub idle after isolated login", [
    { name: "hub", rootPids: [hub.pid] },
  ]);
  const firstAgent = await createAgent(baseUrl, cookie, 1);
  const browserPid = await openSyntheticConversation(baseUrl, cookie);
  const oneSession = await measureScenario("One synthetic conversation + one Agent", [
    { name: "hub", rootPids: [hub.pid] },
    { name: "edge", rootPids: [browserPid] },
    { name: "agent-1", rootPids: [firstAgent.agent.pid] },
    { name: "fixture-app-server-1", rootPids: [firstAgent.fixture.pid] },
  ]);

  const secondAgent = await createAgent(baseUrl, cookie, 2);
  const thirdAgent = await createAgent(baseUrl, cookie, 3);
  const threeAgents = await measureScenario(
    "One open conversation + three Agent connectors",
    [
      { name: "hub", rootPids: [hub.pid] },
      { name: "edge", rootPids: [browserPid] },
      { name: "agent-1", rootPids: [firstAgent.agent.pid] },
      { name: "fixture-app-server-1", rootPids: [firstAgent.fixture.pid] },
      { name: "agent-2", rootPids: [secondAgent.agent.pid] },
      { name: "fixture-app-server-2", rootPids: [secondAgent.fixture.pid] },
      { name: "agent-3", rootPids: [thirdAgent.agent.pid] },
      { name: "fixture-app-server-3", rootPids: [thirdAgent.fixture.pid] },
    ],
  );

  printResults([idle, oneSession, threeAgents]);
}

try {
  await main();
} finally {
  await cleanup();
}
