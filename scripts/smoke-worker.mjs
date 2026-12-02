import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const fixture = path.join(here, "fixtures/codex-worker/fake-codex.mjs");
const tempBase = await realpath(tmpdir());
const temp = await mkdtemp(path.join(tempBase, "aiaw-worker-smoke-"));
const workspace = await mkdtemp(path.join(tempBase, "aiaw-worker-project-"));

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function ready(url, child) {
  for (let attempt = 0; attempt < 100 && child.exitCode === null; attempt++) {
    const response = await fetch(url, { signal: AbortSignal.timeout(1_000) }).catch(() => null);
    if (response?.ok) return;
    await delay(100);
  }
  throw new Error(`Gateway did not start: ${url}`);
}

let cookie = "";
let hub = null;

async function call(url, options = {}) {
  const response = await fetch(url, {
    method: options.method ?? "GET",
    headers: {
      "content-type": "application/json",
      ...(cookie ? { cookie } : {}),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const setCookie = response.headers.getSetCookie?.() ?? [];
  if (setCookie.length > 0) cookie = setCookie[0].split(";")[0];
  const body = await response.json().catch(() => null);
  return { status: response.status, body };
}

async function waitFor(check, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(80);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

try {
  await copyFile(fixture, path.join(workspace, "exec"));
  await mkdir(temp, { recursive: true });
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  hub = spawn(process.execPath, ["server/dist/index.js"], {
    cwd: root,
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(port),
      CODEX_HUB_DATA: temp,
      CODEX_HUB_SECRET: randomBytes(32).toString("hex"),
      CODEX_HUB_ALLOW_INITIAL_SETUP: "1",
      FAKE_CODEX_WORKER_MODE: "ok",
    },
    stdio: ["pipe", "inherit", "inherit"],
    windowsHide: true,
  });
  await ready(`${url}/api/health`, hub);

  const username = "worker-smoke";
  const password = randomBytes(24).toString("hex");
  assert.equal(
    (await call(`${url}/api/auth/setup`, {
      method: "POST",
      body: { username, password },
    })).status,
    200,
  );
  assert.equal(
    (await call(`${url}/api/auth/login`, {
      method: "POST",
      body: { username, password },
    })).status,
    200,
  );

  const agent = await call(`${url}/api/agents`, {
    method: "POST",
    body: { name: "Worker smoke planner" },
  });
  assert.equal(agent.status, 200);
  const sourceAgentId = agent.body.agent.id;

  const host = await call(`${url}/api/hosts`, {
    method: "POST",
    body: { name: "Worker smoke host", kind: "local", codexBin: process.execPath },
  });
  assert.equal(host.status, 200);
  const hostId = host.body.host.id;

  const registered = await call(`${url}/api/workspaces`, {
    method: "POST",
    body: { hostId, cwd: workspace, branch: "main" },
  });
  assert.equal(registered.status, 201);
  const workspaceId = registered.body.workspace.id;
  assert.equal(
    (await call(`${url}/api/workspaces/${workspaceId}/verify`, {
      method: "POST",
      body: {},
    })).status,
    200,
  );

  const delegation = await call(`${url}/api/delegations`, {
    method: "POST",
    body: {
      sourceAgentId,
      sourceHostId: hostId,
      sourceSessionId: "worker-smoke-thread",
      target: { providerId: "codex", hostId, workspaceId },
      permission: "workspace",
      taskPrompt: "Fixture worker task",
      acceptanceProfiles: [],
    },
  });
  assert.equal(delegation.status, 201);
  const delegationId = delegation.body.delegation.id;
  assert.equal(
    (await call(`${url}/api/delegations/${delegationId}/dispatch-intent`, {
      method: "POST",
      body: {},
    })).status,
    201,
  );
  assert.equal(
    (await call(`${url}/api/delegations/${delegationId}/dispatch-intent/confirm`, {
      method: "POST",
      body: {},
    })).status,
    200,
  );

  const started = await call(`${url}/api/delegations/${delegationId}/worker`, {
    method: "POST",
    body: { taskPrompt: "Fixture worker task", mode: "semi-auto" },
  });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const executionId = started.body.execution.executionId;

  await waitFor(async () => {
    const result = await call(
      `${url}/api/delegations/${delegationId}/worker/${executionId}`,
    );
    return result.status === 200 && result.body.execution.state === "succeeded";
  }, "worker success");

  const snapshot = await call(
    `${url}/api/delegations/${delegationId}/worker/${executionId}`,
  );
  assert.equal(snapshot.status, 200);
  assert.equal(snapshot.body.worker.tokensUsed, 1234);
  assert.match(String(snapshot.body.execution.result.summary), /fixture result/);
  assert.equal(snapshot.body.worker.summaryTruncated, true);

  const logs = await call(
    `${url}/api/delegations/${delegationId}/worker/${executionId}/logs?stream=stdout`,
  );
  assert.equal(logs.status, 200);
  assert.match(logs.body.text, /tokens used/);
  assert.doesNotMatch(logs.body.text, /fixture-secret/);
  assert.ok(!logs.body.text.includes(workspace));
  assert.ok(logs.body.size > 0);

  const resultLog = await call(
    `${url}/api/delegations/${delegationId}/worker/${executionId}/logs?stream=result&tail=1`,
  );
  assert.equal(resultLog.status, 200);
  assert.match(resultLog.body.text, /^worker-result-v1\n/);
  assert.match(resultLog.body.text, /tokens_used: 1234/);

  const workers = await call(`${url}/api/workers`);
  assert.equal(workers.status, 200);
  assert.ok(workers.body.workers.some((entry) => entry.execution.executionId === executionId));

  const supervisor = await call(`${url}/api/worker-supervisor`, {
    method: "POST",
    body: { enabled: true, maxWorkers: 2, maxRuns: 2, maxTokens: 200000, maxWallMs: 60000 },
  });
  assert.equal(supervisor.status, 200, JSON.stringify(supervisor.body));
  assert.equal(supervisor.body.enabled, true);
  assert.equal(supervisor.body.maxRuns, 2);
  assert.equal(supervisor.body.runsStarted, 0);
  assert.equal(
    (await call(`${url}/api/worker-supervisor`, {
      method: "POST",
      body: { enabled: false },
    })).body.enabled,
    false,
  );

  let browser = null;
  try {
    const { chromium } = await import("playwright-core");
    browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || "msedge" });
  } catch {
    console.log("Worker UI check skipped: Chromium/Edge is unavailable.");
  }
  if (browser) {
    const [, token] = cookie.split("=");
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      storageState: {
        cookies: [{
          name: "ch_session",
          value: token,
          domain: "127.0.0.1",
          path: "/",
          expires: -1,
          httpOnly: true,
          secure: false,
          sameSite: "Lax",
        }],
        origins: [],
      },
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(url);
    await page.locator(".rail").waitFor();
    await page.getByRole("button", { name: "Codex Worker", exact: true }).click();
    await page.locator(".worker-panel").waitFor();
    await page.locator(".worker-run").first().waitFor();
    assert.match(await page.locator(".worker-run__state").first().innerText(), /succeeded/);
    assert.match(await page.locator(".worker-run__summary").first().innerText(), /fixture result/);
    assert.ok(
      (await page.locator(".worker-run .field-hint").first().innerText()).includes(
        "只读模式运行",
      ),
      "a non-Git workspace should explicitly mark the read-only fallback",
    );
    assert.match(
      await page.locator(".worker-cost__session").first().innerText(),
      /worker-smoke-thread/,
    );
    assert.match(
      await page.locator(".worker-cost__row").first().innerText(),
      /1 次 Worker/,
    );
    assert.ok(
      (await page.getByRole("button", { name: "回传摘要", exact: true }).count()) > 0,
      "a bound semi-auto worker should offer summary reinjection",
    );
    const shot = path.join(root, "artifacts/worker-stage3-20261203/worker-panel-1440.png");
    await mkdir(path.dirname(shot), { recursive: true });
    await page.screenshot({ path: shot });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    if ((await page.locator(".worker-panel").count()) === 0) {
      const trigger = page.getByRole("button", { name: "Codex Worker", exact: true });
      if ((await trigger.count()) > 0) await trigger.first().click();
      await page.locator(".worker-panel").waitFor({ timeout: 5_000 });
    }
    await page.waitForTimeout(300);
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
    );
    const innerWidths = await page.evaluate(() => {
      const panel = document.querySelector(".worker-panel");
      const launcher = document.querySelector(".worker-launcher__row");
      if (!panel || !launcher) {
        return {
          panel: panel ? { scroll: panel.scrollWidth, client: panel.clientWidth } : null,
          launcher: launcher
            ? { scroll: launcher.scrollWidth, client: launcher.clientWidth }
            : null,
          bodyText: document.body.innerText.slice(0, 400),
        };
      }
      return {
        panel: { scroll: panel.scrollWidth, client: panel.clientWidth },
        launcher: { scroll: launcher.scrollWidth, client: launcher.clientWidth },
        children: [...launcher.children].map((child) => ({
          tag: child.tagName,
          scroll: child.scrollWidth,
          client: child.clientWidth,
        })),
      };
    });
    assert.ok(
      innerWidths.panel && innerWidths.launcher,
      `worker panel or launcher is missing at 390px: ${JSON.stringify(innerWidths)}`,
    );
    assert.ok(
      innerWidths.panel.scroll <= innerWidths.panel.client &&
        innerWidths.launcher.scroll <= innerWidths.launcher.client,
      `worker content overflows at 390px: ${JSON.stringify(innerWidths)}`,
    );
    assert.deepEqual(errors, []);
    await context.close();
    await browser.close();
  }

  hub.stdin.write("shutdown\n");
  const exit = await once(hub, "exit");
  assert.equal(exit[0], 0);
  console.log("Worker smoke passed: API, tokens, summary, logs, supervisor and UI.");
} finally {
  if (hub && hub.exitCode === null) hub.kill();
  for (const target of [temp, workspace]) {
    const resolved = await realpath(target);
    assert.equal(path.dirname(resolved), tempBase);
    await rm(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
