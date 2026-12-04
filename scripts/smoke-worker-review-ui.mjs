import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const fixture = path.join(here, "fixtures/codex-worker/fake-codex.mjs");
const tempBase = await realpath(tmpdir());
const dataDir = await mkdtemp(path.join(tempBase, "aiaw-worker-review-ui-data-"));
const workspace = await mkdtemp(path.join(tempBase, "aiaw-worker-review-ui-repo-"));
const dateStamp = new Date().toISOString().slice(0, 10).replaceAll("-", "");
const artifactDir = path.join(root, `artifacts/worker-review-snapshot-${dateStamp}`);
const screenshot1440 = path.join(artifactDir, "worker-review-1440.png");
const screenshot390 = path.join(artifactDir, "worker-review-390.png");
const marker = ".ai-agent-workspace/worker-write.txt";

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
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  });
  if (!allowFailure && (result.error || result.status !== 0)) {
    throw new Error(
      `git ${args.join(" ")} failed: ${String(result.stderr ?? result.error?.message ?? "")}`,
    );
  }
  return result;
}

function hashFile(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function workspaceFiles(directory) {
  const files = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (current === directory && entry.name === ".git") continue;
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(absolute);
      } else if (entry.isFile()) {
        files.push({
          path: path.relative(directory, absolute).split(path.sep).join("/"),
          sha256: hashFile(absolute),
        });
      }
    }
  };
  walk(directory);
  return files.sort((left, right) => left.path.localeCompare(right.path));
}

/** Branch, HEAD, index and every checkout file byte, excluding Git metadata. */
function sourceState() {
  const gitDir = git(workspace, ["rev-parse", "--absolute-git-dir"]).stdout.trim();
  const indexPath = path.join(gitDir, "index");
  return {
    branch: git(workspace, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.trim(),
    head: git(workspace, ["rev-parse", "HEAD"]).stdout.trim(),
    status: git(workspace, ["status", "--porcelain", "--untracked-files=all"]).stdout.trim(),
    indexSha256: existsSync(indexPath) ? hashFile(indexPath) : null,
    files: workspaceFiles(workspace),
  };
}

function branchExists(branch) {
  return git(
    workspace,
    ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
    true,
  ).status === 0;
}

try {
  await writeFile(path.join(workspace, "README.md"), "worker review UI fixture\n");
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
  git(workspace, ["config", "user.email", "worker-review-ui@example.com"]);
  git(workspace, ["config", "user.name", "Worker Review UI"]);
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

  const username = "worker-review-ui-smoke";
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
    body: { name: "Worker review UI planner" },
  });
  assert.equal(agent.status, 200);
  const sourceAgentId = agent.body.agent.id;

  const host = await call(`${url}/api/hosts`, {
    method: "POST",
    body: {
      name: "Worker review UI host",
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
      sourceSessionId: "worker-review-ui-thread",
      target: { providerId: "codex", hostId, workspaceId },
      permission: "workspace",
      taskPrompt: "Worker review UI fixture task",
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
    body: { taskPrompt: "Worker review UI fixture task", mode: "semi-auto" },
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

  const sourceBefore = sourceState();
  assert.equal(existsSync(path.join(workspace, marker)), false);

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
  await page.locator('.inspector-switch__button[data-inspector-mode="worker"]').click();
  await page.locator(".worker-panel").waitFor();
  await page.locator(".worker-run").first().waitFor();

  const reviewButton = page.getByRole("button", {
    name: "生成审阅快照",
    exact: true,
  });
  assert.equal(await reviewButton.count(), 1, "one review snapshot action should be available");
  await reviewButton.click();

  const reviewPanel = page.locator(".worker-review");
  await reviewPanel.waitFor({ timeout: 15_000 });
  await reviewPanel.locator(".worker-review__state--draft").waitFor();
  const baselineCodes = await reviewPanel.locator(".worker-review__field code").allInnerTexts();
  assert.equal(baselineCodes.length, 4, "tree/source/worker/base baselines should be visible");
  assert.match(baselineCodes[0].trim(), /^[0-9a-f]{40,64}$/);
  assert.match(baselineCodes[1], /^main\s*·\s*[0-9a-f]{40,64}$/);
  assert.match(baselineCodes[2], /^aiaw\/worker-[^\s]+\s*·\s*[0-9a-f]{40,64}$/);
  assert.match(baselineCodes[3].trim(), /^[0-9a-f]{40,64}$/);

  const confirmCheck = reviewPanel.locator(".worker-review__check input");
  assert.equal(await confirmCheck.count(), 1);
  await confirmCheck.check();
  const confirmButton = reviewPanel.getByRole("button", {
    name: "确认审阅快照",
    exact: true,
  });
  await waitFor(() => confirmButton.isEnabled(), "confirmation to become enabled");
  await confirmButton.click();
  await reviewPanel.locator(".worker-review__state--confirmed").waitFor({ timeout: 15_000 });

  const candidateButton = reviewPanel.getByRole("button", {
    name: "创建候选分支",
    exact: true,
  });
  assert.equal(await candidateButton.count(), 1);
  await candidateButton.click();
  await reviewPanel.locator(".worker-review__state--candidate_created").waitFor({
    timeout: 15_000,
  });

  const latest = await call(
    `${url}/api/delegations/${delegationId}/worker/${executionId}/review`,
  );
  assert.equal(latest.status, 200);
  assert.equal(latest.body.review.state, "candidate_created");
  assert.match(latest.body.review.candidateBranch, /^aiaw\/candidate-[0-9a-f]{8}$/);
  assert.match(latest.body.review.candidateCommit, /^[0-9a-f]{40,64}$/);
  assert.equal(branchExists(latest.body.review.candidateBranch), true);
  assert.equal(
    git(workspace, [
      "rev-parse",
      `refs/heads/${latest.body.review.candidateBranch}^{tree}`,
    ]).stdout.trim(),
    latest.body.review.treeHash,
  );
  const candidateField = reviewPanel.locator(".worker-review__field.is-wide");
  await candidateField.waitFor();
  assert.match(
    await candidateField.innerText(),
    new RegExp(
      `候选分支[\\s\\S]*${latest.body.review.candidateBranch}[\\s\\S]*${latest.body.review.candidateCommit}`,
    ),
  );

  const sourceAfter = sourceState();
  assert.equal(sourceAfter.branch, sourceBefore.branch);
  assert.equal(sourceAfter.head, sourceBefore.head);
  assert.equal(sourceAfter.status, sourceBefore.status);
  assert.equal(sourceAfter.indexSha256, sourceBefore.indexSha256);
  assert.deepEqual(sourceAfter.files, sourceBefore.files);
  assert.equal(existsSync(path.join(workspace, marker)), false);

  const buttonTexts = await page.getByRole("button").allTextContents();
  assert.equal(
    buttonTexts.some((label) => /(merge|apply|合并|应用)/i.test(label)),
    false,
    `review UI must not expose merge/apply actions: ${JSON.stringify(buttonTexts)}`,
  );

  await mkdir(artifactDir, { recursive: true });
  await reviewPanel.scrollIntoViewIfNeeded();
  await page.screenshot({ path: screenshot1440 });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  if ((await page.locator(".worker-panel").count()) === 0) {
    const trigger = page.locator('.inspector-switch__button[data-inspector-mode="worker"]');
    if ((await trigger.count()) > 0) await trigger.first().click();
    await page.locator(".worker-panel").waitFor({ timeout: 5_000 });
  }
  await page.waitForTimeout(300);
  if ((await page.locator(".worker-review").count()) === 0) {
    const mobileReviewButton = page.getByRole("button", {
      name: "生成审阅快照",
      exact: true,
    });
    await mobileReviewButton.waitFor({ timeout: 5_000 });
    await mobileReviewButton.click();
    await page.locator(".worker-review__state--draft").waitFor({ timeout: 15_000 });
  }
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    true,
  );
  const mobileWidths = await page.evaluate(() => {
    const panel = document.querySelector(".worker-panel");
    const review = document.querySelector(".worker-review");
    const grid = document.querySelector(".worker-review__grid");
    return {
      panel: panel ? { scroll: panel.scrollWidth, client: panel.clientWidth } : null,
      review: review ? { scroll: review.scrollWidth, client: review.clientWidth } : null,
      grid: grid ? { scroll: grid.scrollWidth, client: grid.clientWidth } : null,
    };
  });
  assert.ok(
    mobileWidths.panel && mobileWidths.review && mobileWidths.grid,
    `Worker review is missing at 390px: ${JSON.stringify(mobileWidths)}`,
  );
  assert.ok(
    mobileWidths.panel.scroll <= mobileWidths.panel.client &&
      mobileWidths.review.scroll <= mobileWidths.review.client &&
      mobileWidths.grid.scroll <= mobileWidths.grid.client,
    `Worker review overflows at 390px: ${JSON.stringify(mobileWidths)}`,
  );
  await page.locator(".worker-review").scrollIntoViewIfNeeded();
  await page.screenshot({ path: screenshot390 });
  assert.deepEqual(errors, []);

  const beforeCleanup = await call(
    `${url}/api/delegations/${delegationId}/worker/${executionId}/review`,
  );
  assert.equal(beforeCleanup.status, 200);
  if (["draft", "confirmed"].includes(beforeCleanup.body.review.state)) {
    const abandoned = await call(
      `${url}/api/delegations/${delegationId}/worker/${executionId}/review/abandon`,
      { method: "POST", body: { reviewId: beforeCleanup.body.review.id } },
    );
    assert.equal(abandoned.status, 200, JSON.stringify(abandoned.body));
    assert.equal(abandoned.body.review.state, "abandoned");
  }

  const cleanupResponse = await call(
    `${url}/api/delegations/${delegationId}/worker/${executionId}/worktree`,
    { method: "DELETE" },
  );
  assert.equal(cleanupResponse.status, 200, JSON.stringify(cleanupResponse.body));
  assert.equal(cleanupResponse.body.state, "completed");
  assert.equal(cleanupResponse.body.removed, true);
  assert.equal(
    existsSync(path.join(dataDir, "delegation-worktrees", `worker-${executionId}`)),
    false,
  );
  assert.equal(branchExists(latest.body.review.candidateBranch), true);
  assert.equal(
    git(workspace, ["cat-file", "-e", `${latest.body.review.candidateCommit}^{commit}`], true)
      .status,
    0,
  );
  const postCleanupReview = await call(
    `${url}/api/delegations/${delegationId}/worker/${executionId}/review`,
  );
  assert.equal(postCleanupReview.status, 200);
  assert.equal(postCleanupReview.body.review.id, beforeCleanup.body.review.id);
  assert.equal(postCleanupReview.body.review.state, beforeCleanup.body.review.state === "draft" ? "abandoned" : beforeCleanup.body.review.state);

  await context.close();
  await browser.close();
  browser = null;

  hub.stdin.write("shutdown\n");
  const exit = await once(hub, "exit");
  hub = null;
  assert.equal(exit[0], 0, "Gateway should exit cleanly");
  console.log(
    `Worker review UI smoke passed: ${latest.body.review.candidateBranch} survived cleanup; screenshots ${screenshot1440}, ${screenshot390}`,
  );
} finally {
  if (browser) await browser.close().catch(() => {});
  if (hub && hub.exitCode === null) hub.kill();
  for (const target of [dataDir, workspace]) {
    if (!existsSync(target)) continue;
    const resolved = await realpath(target);
    assert.equal(path.dirname(resolved), tempBase, "temp directory left the OS temp root");
    assert.match(path.basename(resolved), /^aiaw-worker-review-ui-/);
    await rm(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
