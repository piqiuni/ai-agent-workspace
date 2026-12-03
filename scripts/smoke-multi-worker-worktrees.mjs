#!/usr/bin/env node
// Proves that two writable Codex Workers on one Host/Workspace use distinct
// isolated worktrees, and that explicit cleanup removes both without touching
// the source checkout.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const fixture = path.join(here, "fixtures/codex-worker/fake-codex.mjs");
const tempBase = await realpath(tmpdir());
const dataDir = await mkdtemp(path.join(tempBase, "aiaw-multi-worker-data-"));
const workspace = await mkdtemp(path.join(tempBase, "aiaw-multi-worker-repo-"));
const markerA = ".ai-agent-workspace/worker-a.txt";
const markerB = ".ai-agent-workspace/worker-b.txt";

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function ready(url, child) {
  for (let attempt = 0; attempt < 100 && child.exitCode === null; attempt += 1) {
    const response = await fetch(url, { signal: AbortSignal.timeout(1_000) }).catch(
      () => null,
    );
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

async function waitFor(check, label, timeoutMs = 30_000) {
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
  await writeFile(path.join(workspace, "README.md"), "multi-worker fixture\n");
  await writeFile(
    path.join(workspace, "exec"),
    [
      "#!/usr/bin/env node",
      'const { spawn } = require("node:child_process");',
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
  git(workspace, ["config", "user.email", "multi-worker@example.com"]);
  git(workspace, ["config", "user.name", "Multi Worker Smoke"]);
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
    },
    stdio: ["pipe", "inherit", "inherit"],
    windowsHide: true,
  });
  await ready(`${url}/api/health`, hub);

  const username = "multi-worker-worktrees-smoke";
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
    body: { name: "Multi-worker planner" },
  });
  assert.equal(agent.status, 200);
  const sourceAgentId = agent.body.agent.id;

  const host = await call(`${url}/api/hosts`, {
    method: "POST",
    body: {
      name: "Multi-worker local host",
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

  async function createDelegation(label, taskPrompt) {
    const delegation = await call(`${url}/api/delegations`, {
      method: "POST",
      body: {
        sourceAgentId,
        sourceHostId: hostId,
        sourceSessionId: "multi-worker-worktrees-thread",
        target: { providerId: "codex", hostId, workspaceId },
        permission: "workspace",
        taskPrompt,
        acceptanceProfiles: [],
      },
    });
    assert.equal(delegation.status, 201, JSON.stringify(delegation.body));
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
    return { delegationId, label };
  }

  const taskA = "Write only .ai-agent-workspace/worker-a.txt for worker A.";
  const taskB = "Write only .ai-agent-workspace/worker-b.txt for worker B.";
  const delegationA = await createDelegation("a", taskA);
  const delegationB = await createDelegation("b", taskB);

  const [startedA, startedB] = await Promise.all([
    call(`${url}/api/delegations/${delegationA.delegationId}/worker`, {
      method: "POST",
      body: { taskPrompt: taskA, mode: "semi-auto" },
    }),
    call(`${url}/api/delegations/${delegationB.delegationId}/worker`, {
      method: "POST",
      body: { taskPrompt: taskB, mode: "semi-auto" },
    }),
  ]);
  assert.equal(startedA.status, 202, JSON.stringify(startedA.body));
  assert.equal(startedB.status, 202, JSON.stringify(startedB.body));
  const executionA = startedA.body.execution.executionId;
  const executionB = startedB.body.execution.executionId;
  assert.notEqual(executionA, executionB);

  async function snapshot(delegationId, executionId) {
    const result = await call(
      `${url}/api/delegations/${delegationId}/worker/${executionId}`,
    );
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body;
  }

  await waitFor(async () => {
    const [a, b] = await Promise.all([
      snapshot(delegationA.delegationId, executionA),
      snapshot(delegationB.delegationId, executionB),
    ]);
    return a.execution.state === "succeeded" && b.execution.state === "succeeded";
  }, "both isolated workers to succeed", 45_000);

  const snapshotA = await snapshot(delegationA.delegationId, executionA);
  const snapshotB = await snapshot(delegationB.delegationId, executionB);
  const worktreeA = snapshotA.worker?.worktree;
  const worktreeB = snapshotB.worker?.worktree;
  assert.ok(worktreeA, "worker A should have a worktree");
  assert.ok(worktreeB, "worker B should have a worktree");
  assert.notEqual(worktreeA.branch, worktreeB.branch);
  assert.match(worktreeA.branch, /^aiaw\/worker-/);
  assert.match(worktreeB.branch, /^aiaw\/worker-/);
  assert.equal(worktreeA.baseBranch, "main");
  assert.equal(worktreeB.baseBranch, "main");
  assert.equal(snapshotA.worker.readonlyFallback, false);
  assert.equal(snapshotB.worker.readonlyFallback, false);
  assert.deepEqual(snapshotA.worker.writePolicy, {
    permission: "workspace",
    sandbox: "workspace-write",
    worktreeRequired: true,
    writable: true,
  });
  assert.deepEqual(snapshotB.worker.writePolicy, {
    permission: "workspace",
    sandbox: "workspace-write",
    worktreeRequired: true,
    writable: true,
  });

  const worktreePathA = path.join(
    dataDir,
    "delegation-worktrees",
    `worker-${executionA}`,
  );
  const worktreePathB = path.join(
    dataDir,
    "delegation-worktrees",
    `worker-${executionB}`,
  );
  assert.notEqual(worktreePathA, worktreePathB);
  assert.equal(existsSync(worktreePathA), true);
  assert.equal(existsSync(worktreePathB), true);
  assert.equal(existsSync(path.join(worktreePathA, markerA)), true);
  assert.equal(existsSync(path.join(worktreePathA, markerB)), false);
  assert.equal(existsSync(path.join(worktreePathB, markerA)), false);
  assert.equal(existsSync(path.join(worktreePathB, markerB)), true);
  assert.equal(existsSync(path.join(workspace, markerA)), false);
  assert.equal(existsSync(path.join(workspace, markerB)), false);
  assert.ok(snapshotA.worker.worktree.changedFiles.includes(markerA));
  assert.ok(snapshotB.worker.worktree.changedFiles.includes(markerB));
  assert.equal(branchExists(worktreeA.branch), true);
  assert.equal(branchExists(worktreeB.branch), true);

  const cleanedA = await call(
    `${url}/api/delegations/${delegationA.delegationId}/worker/${executionA}/worktree`,
    { method: "DELETE" },
  );
  const cleanedB = await call(
    `${url}/api/delegations/${delegationB.delegationId}/worker/${executionB}/worktree`,
    { method: "DELETE" },
  );
  assert.equal(cleanedA.status, 200, JSON.stringify(cleanedA.body));
  assert.equal(cleanedB.status, 200, JSON.stringify(cleanedB.body));
  assert.equal(cleanedA.body.removed, true);
  assert.equal(cleanedB.body.removed, true);

  const cleanedSnapshotA = await snapshot(delegationA.delegationId, executionA);
  const cleanedSnapshotB = await snapshot(delegationB.delegationId, executionB);
  assert.equal(cleanedSnapshotA.execution.worktreeCleanup?.removed, true);
  assert.equal(cleanedSnapshotB.execution.worktreeCleanup?.removed, true);
  assert.equal(cleanedSnapshotA.execution.worktreeCleanup?.state, "completed");
  assert.equal(cleanedSnapshotB.execution.worktreeCleanup?.state, "completed");
  assert.equal(existsSync(worktreePathA), false);
  assert.equal(existsSync(worktreePathB), false);
  assert.equal(branchExists(worktreeA.branch), false);
  assert.equal(branchExists(worktreeB.branch), false);
  const worktreeList = String(
    git(workspace, ["worktree", "list", "--porcelain"]).stdout ?? "",
  );
  assert.equal(worktreeList.includes(worktreePathA), false);
  assert.equal(worktreeList.includes(worktreePathB), false);
  assert.equal(String(git(workspace, ["status", "--porcelain"]).stdout ?? "").trim(), "");
  assert.equal(existsSync(path.join(workspace, markerA)), false);
  assert.equal(existsSync(path.join(workspace, markerB)), false);

  hub.stdin.write("shutdown\n");
  const exit = await once(hub, "exit");
  hub = null;
  assert.equal(exit[0], 0, "Gateway should exit cleanly");
  console.log(
    `Multi-worker worktree smoke passed: ${worktreeA.branch} -> ${markerA}; ${worktreeB.branch} -> ${markerB}`,
  );
} finally {
  if (hub && hub.exitCode === null) hub.kill();
  for (const target of [dataDir, workspace]) {
    if (!existsSync(target)) continue;
    const resolved = await realpath(target);
    assert.equal(path.dirname(resolved), tempBase, "temp directory left the OS temp root");
    assert.match(
      path.basename(resolved),
      /^aiaw-multi-worker-(data|repo)-/,
      "unexpected temporary directory name",
    );
    await rm(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
