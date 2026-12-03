import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const fixture = path.join(here, "fixtures/codex-worker/fake-codex.mjs");
const tempBase = await realpath(tmpdir());
const dataDir = await mkdtemp(path.join(tempBase, "aiaw-worker-worktree-ui-data-"));
const workspace = await mkdtemp(path.join(tempBase, "aiaw-worker-worktree-ui-repo-"));
const marker = ".ai-agent-workspace/worker-write.txt";
const screenshot = path.join(
  root,
  "artifacts/worker-worktree-cleanup-20261204/worktree-cleanup-1440.png",
);
const diffScreenshot = path.join(
  root,
  "artifacts/worker-worktree-cleanup-20261204/worktree-diff-1440.png",
);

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
let browser = null;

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

function git(cwd, args, allowFailure = false) {
  const result = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    timeout: 30_000,
    windowsHide: true,
  });
  if (!allowFailure && (result.error || result.status !== 0)) {
    throw new Error(
      `git ${args.join(" ")} failed: ${String(result.stderr ?? result.error?.message ?? "")}`,
    );
  }
  return result;
}

function branchExists(branch) {
  return git(workspace, ["rev-parse", "--verify", `${branch}^{commit}`], true).status === 0;
}

try {
  await writeFile(path.join(workspace, "README.md"), "worker worktree UI fixture\n");
  await writeFile(
    path.join(workspace, "exec"),
    [
      "#!/usr/bin/env node",
      'import { spawn } from "node:child_process";',
      `const fixture = ${JSON.stringify(fixture)};`,
      "const child = spawn(process.execPath, [fixture, '--fixture-mode=write', ...process.argv.slice(2)], {",
      "  stdio: 'inherit',",
      "  windowsHide: true,",
      "});",
      "child.on('error', (error) => {",
      "  console.error(error);",
      "  process.exitCode = 1;",
      "});",
      "child.on('exit', (code) => {",
      "  process.exitCode = code ?? 1;",
      "});",
      "",
    ].join("\n"),
  );
  git(workspace, ["init", "--quiet"]);
  git(workspace, ["config", "user.email", "worker-worktree-ui@example.com"]);
  git(workspace, ["config", "user.name", "Worker Worktree UI"]);
  git(workspace, ["add", "README.md", "exec"]);
  git(workspace, ["commit", "--quiet", "-m", "initial"]);
  git(workspace, ["branch", "-M", "main"]);

  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  hub = spawn(process.execPath, ["server/dist/index.js"], {
    cwd: root,
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(port),
      CODEX_HUB_DATA: dataDir,
      CODEX_HUB_SECRET: randomBytes(32).toString("hex"),
      CODEX_HUB_ALLOW_INITIAL_SETUP: "1",
      FAKE_CODEX_WORKER_MODE: "write",
    },
    stdio: ["pipe", "inherit", "inherit"],
    windowsHide: true,
  });
  await ready(`${url}/api/health`, hub);

  const username = "worker-worktree-ui-smoke";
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
    body: { name: "Worker worktree UI planner" },
  });
  assert.equal(agent.status, 200);
  const sourceAgentId = agent.body.agent.id;

  const host = await call(`${url}/api/hosts`, {
    method: "POST",
    body: {
      name: "Worker worktree UI host",
      kind: "local",
      codexBin: process.execPath,
    },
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
      sourceSessionId: "worker-worktree-ui-thread",
      target: { providerId: "codex", hostId, workspaceId },
      permission: "workspace",
      taskPrompt: "Worker worktree UI fixture task",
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
    body: { taskPrompt: "Worker worktree UI fixture task", mode: "semi-auto" },
  });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const executionId = started.body.execution.executionId;

  await waitFor(async () => {
    const result = await call(
      `${url}/api/delegations/${delegationId}/worker/${executionId}`,
    );
    return result.status === 200 && result.body.execution.state === "succeeded";
  }, "worker success", 30_000);

  const snapshot = await call(
    `${url}/api/delegations/${delegationId}/worker/${executionId}`,
  );
  assert.equal(snapshot.status, 200);
  const worktree = snapshot.body.worker?.worktree;
  assert.ok(worktree, "a writable Git workspace should produce a worker worktree");
  assert.match(worktree.branch, /^aiaw\/worker-/);
  assert.equal(worktree.baseBranch, "main");
  assert.ok(
    worktree.changedFiles.includes(marker) || String(worktree.diffStat).includes(marker),
    `worktree evidence should include ${marker}: ${JSON.stringify(worktree)}`,
  );

  const worktreePath = path.join(dataDir, "delegation-worktrees", `worker-${executionId}`);
  assert.equal(existsSync(worktreePath), true, "worker worktree should persist for review");
  assert.equal(branchExists(worktree.branch), true, "worker branch should exist before cleanup");
  assert.equal(
    existsSync(path.join(workspace, marker)),
    false,
    "the source checkout must not contain the worker marker",
  );

  const { chromium } = await import("playwright-core");
  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || "msedge" });
  const [, token] = cookie.split("=");
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    storageState: {
      cookies: [
        {
          name: "ch_session",
          value: token,
          domain: "127.0.0.1",
          path: "/",
          expires: -1,
          httpOnly: true,
          secure: false,
          sameSite: "Lax",
        },
      ],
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

  const worktreePanel = page.locator(".worker-run__worktree").first();
  await worktreePanel.waitFor();
  const worktreeText = await worktreePanel.innerText();
  assert.match(worktreeText, /aiaw\/worker-/);
  assert.match(worktreeText, /1 个文件/);

  const diffButton = page.getByRole("button", {
    name: "查看 Diff",
    exact: true,
  });
  assert.equal(await diffButton.count(), 1, "the worktree diff action should be available");
  await diffButton.click();
  const diffPanel = page.locator(".worker-diff");
  await diffPanel.waitFor({ timeout: 15_000 });
  const diffText = await diffPanel.locator(".worker-diff__text").innerText();
  const diffStat = await diffPanel.locator(".worker-diff__stat").innerText();
  assert.match(
    diffText,
    /diff --git a\/\.ai-agent-workspace\/worker-write\.txt b\/\.ai-agent-workspace\/worker-write\.txt/,
  );
  assert.match(diffText, /\+fixture worker wrote this file/);
  assert.match(diffStat, /\.ai-agent-workspace\/worker-write\.txt/);
  assert.match(diffStat, /1 \+/);
  await mkdir(path.dirname(diffScreenshot), { recursive: true });
  await page.screenshot({ path: diffScreenshot });
  await diffPanel.getByRole("button", { name: "关闭", exact: true }).click();

  const cleanupButton = page.getByRole("button", {
    name: "清理 Worktree",
    exact: true,
  });
  assert.equal(await cleanupButton.count(), 1, "the worktree cleanup action should be available");
  await cleanupButton.click();
  await page
    .locator(".worker-run__worktree .field-hint")
    .filter({ hasText: "已清理" })
    .waitFor({ timeout: 15_000 });

  const cleanedSnapshot = await call(
    `${url}/api/delegations/${delegationId}/worker/${executionId}`,
  );
  assert.equal(cleanedSnapshot.status, 200);
  const cleanupRecord = cleanedSnapshot.body.execution.worktreeCleanup;
  assert.ok(cleanupRecord, "cleanup should be persisted in the worker snapshot");
  assert.equal(cleanupRecord.branch, worktree.branch);
  assert.equal(cleanupRecord.removed, true);
  assert.equal(cleanupRecord.state, "completed");

  await mkdir(path.dirname(screenshot), { recursive: true });
  await page.screenshot({ path: screenshot });
  assert.deepEqual(errors, []);
  await context.close();
  await browser.close();
  browser = null;

  assert.equal(existsSync(worktreePath), false, "cleanup should remove the worktree directory");
  assert.equal(branchExists(worktree.branch), false, "cleanup should delete the worker branch");
  assert.equal(
    existsSync(path.join(workspace, marker)),
    false,
    "the source checkout must still not contain the worker marker",
  );

  hub.stdin.write("shutdown\n");
  const exit = await once(hub, "exit");
  hub = null;
  assert.equal(exit[0], 0, "Gateway should exit cleanly");
  console.log(
    `Worker worktree UI smoke passed: ${worktree.branch}; screenshot ${screenshot}`,
  );
} finally {
  if (browser) await browser.close().catch(() => {});
  if (hub && hub.exitCode === null) hub.kill();
  for (const target of [dataDir, workspace]) {
    if (!existsSync(target)) continue;
    const resolved = await realpath(target);
    assert.equal(path.dirname(resolved), tempBase, "temp directory left the OS temp root");
    assert.match(path.basename(resolved), /^aiaw-worker-worktree-ui-/);
    await rm(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
