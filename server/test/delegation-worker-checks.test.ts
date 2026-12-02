import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after, describe } from "node:test";
import type { HostConfig } from "../src/db.js";

const tempBase = await realpath(tmpdir());
const dataDir = await mkdtemp(path.join(tempBase, "aiaw-worker-checks-data-"));
const repoDir = await mkdtemp(path.join(tempBase, "aiaw-worker-checks-repo-"));
const missingRepoDir = await mkdtemp(
  path.join(tempBase, "aiaw-worker-checks-missing-repo-"),
);
process.env.CODEX_HUB_DATA = dataDir;

const db = await import("../src/db.js");
const checks = await import("../src/delegationWorkerChecks.js");
const workerStore = await import("../src/delegationWorkerStore.js");
const worktrees = await import("../src/delegationWorktree.js");

type Reply = {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number | null;
  timedOut: boolean;
};

function runGit(cwd: string, args: string[]): string {
  const result = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    timeout: 60_000,
    windowsHide: true,
  });
  assert.equal(
    result.status,
    0,
    `git ${args.join(" ")} failed: ${String(
      result.stderr ?? result.error?.message ?? "",
    ).trim()}`,
  );
  return String(result.stdout ?? "").trim();
}

function reply(
  input: Partial<Reply> = {},
): Reply {
  return {
    ok: input.ok ?? true,
    stdout: input.stdout ?? "",
    stderr: input.stderr ?? "",
    code: input.code === undefined ? (input.ok === false ? 1 : 0) : input.code,
    timedOut: input.timedOut ?? false,
  };
}

function createFixtureRepo(root: string): void {
  runGit(root, ["init"]);
  runGit(root, ["config", "user.email", "fixture@example.test"]);
  runGit(root, ["config", "user.name", "Fixture"]);
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ scripts: { typecheck: "tsc" } }),
  );
  fs.writeFileSync(path.join(root, "README.md"), "fixture\n");
  runGit(root, ["add", "."]);
  runGit(root, ["commit", "-m", "fixture"]);
  runGit(root, ["branch", "-M", "main"]);
}

function createFakeTsc(nodeModulesRoot: string): void {
  const binDir = path.join(nodeModulesRoot, ".bin");
  const typescriptBin = path.join(nodeModulesRoot, "typescript", "bin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(typescriptBin, { recursive: true });
  const posixScript = "#!/bin/sh\nprintf 'fixture-tsc\\n'\n";
  const windowsScript = "@echo off\r\necho fixture-tsc\r\n";
  for (const target of [
    path.join(binDir, "tsc"),
    path.join(typescriptBin, "tsc"),
  ]) {
    fs.writeFileSync(target, posixScript);
    if (process.platform !== "win32") fs.chmodSync(target, 0o755);
  }
  fs.writeFileSync(path.join(binDir, "tsc.cmd"), windowsScript);
}

createFixtureRepo(repoDir);
createFixtureRepo(missingRepoDir);
createFakeTsc(path.join(repoDir, "node_modules"));
const baseCommit = runGit(repoDir, ["rev-parse", "HEAD"]);

const userId = "worker-checks-user";
const localHostId = "worker-checks-local-host";
const localWorkspaceId = "worker-checks-local-workspace";
const localDelegationId = "worker-checks-local";
const missingHostId = "worker-checks-missing-host";
const missingWorkspaceId = "worker-checks-missing-workspace";
const missingDelegationId = "worker-checks-missing";
const sshHostId = "worker-checks-ssh-host";
const sshWorkspaceId = "worker-checks-ssh-workspace";
const sshDelegationId = "worker-checks-ssh";
const REMOTE_REPO_ROOT = "/srv/workspaces/repo";
const REMOTE_HOME = "/home/dev";

db.createUser({
  id: userId,
  username: userId,
  passwordHash: "fixture",
  role: "admin",
});
db.insertAgent(userId, "worker-checks-agent", "Checks Fixture", "fixture-token-hash");

function seedHostAndWorkspace(input: {
  hostId: string;
  workspaceId: string;
  delegationId: string;
  kind: "local" | "ssh";
  repoRoot?: string;
}): void {
  db.insertHost(userId, input.hostId, {
    name: `Worker checks ${input.kind} fixture host`,
    kind: input.kind,
    ...(input.kind === "local"
      ? { codexBin: process.execPath }
      : { sshTarget: "fixture@127.0.0.1" }),
    enabled: true,
  });
  const hostRoot =
    input.kind === "local" ? input.repoRoot ?? repoDir : REMOTE_REPO_ROOT;
  db.insertWorkspace({
    id: input.workspaceId,
    userId,
    projectId: null,
    hostId: input.hostId,
    cwd: hostRoot,
    branch: "main",
    kind: "checkout",
    parentWorkspaceId: null,
  });
  db.savePathMapping({
    userId,
    hostId: input.hostId,
    workspaceId: input.workspaceId,
    localRoot: input.kind === "local" ? hostRoot : null,
    hostRoot,
    state: "verified",
    platform: input.kind === "local"
      ? process.platform === "win32"
        ? "win32"
        : "posix"
      : "posix",
    caseSensitivity: input.kind === "local" && process.platform === "win32"
      ? "insensitive"
      : "sensitive",
    homePath: input.kind === "local" ? path.dirname(hostRoot) : REMOTE_HOME,
    verifiedAt: Date.now(),
    errorCode: null,
    error: null,
  });
  db.insertDelegation({
    id: input.delegationId,
    userId,
    sourceAgentId: "worker-checks-agent",
    targetProviderId: "codex",
    targetHostId: input.hostId,
    targetWorkspaceId: input.workspaceId,
    targetWorkspaceRoot: hostRoot,
    taskPrompt: "Worker checks fixture delegation",
    permission: "workspace",
    acceptanceCommands: [],
    acceptanceProfileIds: [],
    dependsOn: [],
    status: "planned",
    timeoutSeconds: 600,
    expiresAt: Date.now() + 30 * 60_000,
    canceledAt: null,
  });
}

seedHostAndWorkspace({
  hostId: localHostId,
  workspaceId: localWorkspaceId,
  delegationId: localDelegationId,
  kind: "local",
});
seedHostAndWorkspace({
  hostId: sshHostId,
  workspaceId: sshWorkspaceId,
  delegationId: sshDelegationId,
  kind: "ssh",
});
seedHostAndWorkspace({
  hostId: missingHostId,
  workspaceId: missingWorkspaceId,
  delegationId: missingDelegationId,
  kind: "local",
  repoRoot: missingRepoDir,
});

function seedRun(input: {
  executionId: string;
  state: string;
  branch: string;
  delegationId?: string;
  hostId?: string;
  workspaceId?: string;
}): void {
  const now = Date.now();
  const result = {
    summary: "fixture",
    changedFiles: ["package.json"],
    artifactRefs: [],
    errorCode: null,
    error: null,
    collectedAt: now,
    worker: {
      adapter: "codex-exec-worker-v1",
      mode: "semi-auto",
      pid: null,
      exitCode: 0,
      signal: null,
      tokensUsed: 0,
      summaryTruncated: false,
      logBytes: { stdout: 0, stderr: 0, result: 0 },
      worktree: {
        branch: input.branch,
        baseBranch: "main",
        baseCommit,
        changedFiles: ["package.json"],
        diffStat: "",
      },
      startedAt: now,
      endedAt: now,
    },
  };
  db.db
    .prepare(
      `INSERT INTO delegation_runtime_runs
         (execution_id, user_id, delegation_id, provider_id, host_id, workspace_id,
          state, revision, cancel_epoch, adapter_version, result_json, created_at, updated_at)
       VALUES (?, ?, ?, 'codex', ?, ?, ?, 1, 0, 'codex-exec-worker-v1', ?, ?, ?)`,
    )
    .run(
      input.executionId,
      userId,
      input.delegationId ?? localDelegationId,
      input.hostId ?? localHostId,
      input.workspaceId ?? localWorkspaceId,
      input.state,
      JSON.stringify(result),
      now,
      now,
    );
}

function branchFor(delegationId: string, executionId: string): string {
  return `aiaw/worker-${delegationId.slice(0, 8)}-${executionId.slice(0, 8)}`;
}

function seedLocalWorker(
  state = "succeeded",
  target: {
    delegationId?: string;
    hostId?: string;
    workspaceId?: string;
    repoRoot?: string;
  } = {},
): {
  executionId: string;
  branch: string;
  worktreePath: string;
} {
  const executionId = randomUUID();
  const delegationId = target.delegationId ?? localDelegationId;
  const created = worktrees.createWorkerWorktree({
    repoRoot: target.repoRoot ?? repoDir,
    delegationId,
    executionId,
    baseBranch: "main",
  });
  seedRun({
    executionId,
    state,
    branch: created.branch,
    delegationId,
    hostId: target.hostId ?? localHostId,
    workspaceId: target.workspaceId ?? localWorkspaceId,
  });
  return { executionId, branch: created.branch, worktreePath: created.worktreePath };
}

function localRuntime(
  replyForCommand: (command: string[], cwd: string) => Reply,
): {
  localCommands: Array<{
    command: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
  }>;
  runLocalCommand: (
    command: string[],
    options: { cwd: string; timeoutMs: number; env: NodeJS.ProcessEnv },
  ) => Promise<Reply>;
} {
  const localCommands: Array<{
    command: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
  }> = [];
  return {
    localCommands,
    runLocalCommand: async (command, options) => {
      localCommands.push({
        command,
        cwd: options.cwd,
        env: options.env,
      });
      return replyForCommand(command, options.cwd);
    },
  };
}

function sshRuntime(
  input: {
    branch: string;
    worktreePath: string;
    npmReply?: Reply;
    topLevel?: string;
    dependencySource?: "worktree" | "source" | "missing";
  },
): {
  commands: string[][];
  runRemoteAsync: (config: HostConfig, command: string[]) => Promise<Reply>;
} {
  const commands: string[][] = [];
  return {
    commands,
    runRemoteAsync: async (_config, command) => {
      commands.push(command);
      if (command[0] === "sh") {
        const script = command[2] ?? "";
        if (script.includes("aiaw-worker-dependency-probe")) {
          if (input.dependencySource === "missing") {
            return reply({ ok: false, code: 4 });
          }
          const candidates = command.slice(4);
          const prefix =
            input.dependencySource === "worktree"
              ? `${input.worktreePath}/node_modules/`
              : `${REMOTE_REPO_ROOT}/node_modules/`;
          const selected = candidates.find((candidate) =>
            candidate.startsWith(prefix),
          );
          return selected
            ? reply({ stdout: `${selected}\n` })
            : reply({ ok: false, code: 4 });
        }
        if (script.includes("aiaw-worker-typecheck")) {
          return input.npmReply ?? reply({ stdout: "typecheck ok\n" });
        }
        return reply({
          stdout: `root=${REMOTE_REPO_ROOT}\ntarget=${REMOTE_REPO_ROOT}\n`,
        });
      }
      if (command.includes("--show-toplevel")) {
        return reply({ stdout: input.topLevel ?? input.worktreePath });
      }
      if (command.includes("--abbrev-ref")) {
        return reply({ stdout: input.branch });
      }
      if (command.includes("ls-files")) {
        return reply({ stdout: "package.json\n" });
      }
      return reply();
    },
  };
}

after(async () => {
  try {
    db.db.close();
  } catch {
    /* the test process may already have closed the connection */
  }
  for (const target of [dataDir, repoDir, missingRepoDir]) {
    await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe("Codex Worker bounded checks", () => {
  test("schema migration adds a nullable bounded check column idempotently", async () => {
    const schema = await import("../src/db/schema.js");
    schema.initializeSchema(db.db);
    schema.initializeSchema(db.db);
    const columns = new Set(
      (db.db.prepare("PRAGMA table_info(delegation_runtime_runs)").all() as Array<{
        name: string;
      }>).map((column) => column.name),
    );
    assert.ok(columns.has("worker_checks_json"));
  });

  test("local typecheck passes and persists without changing state or revision", async () => {
    const worker = seedLocalWorker();
    const runtime = localRuntime(() => reply({ stdout: "typecheck ok\n" }));
    const before = workerStore.getCodexWorkerRun(userId, worker.executionId);
    const receipt = await checks.runCodexWorkerCheck(
      userId,
      localDelegationId,
      worker.executionId,
      "typecheck",
      runtime,
    );

    assert.equal(receipt.status, "passed");
    assert.equal(receipt.exitCode, 0);
    assert.equal(receipt.transport, "local");
    assert.equal(receipt.dependencySource, "source");
    assert.equal(receipt.command, "npm run typecheck");
    assert.equal(runtime.localCommands.length, 1);
    assert.equal(runtime.localCommands[0]?.cwd, worker.worktreePath);
    const sourceBin = path.join(repoDir, "node_modules", ".bin");
    assert.equal(
      (runtime.localCommands[0]?.env.PATH ?? "").split(path.delimiter)[0],
      sourceBin,
    );
    assert.equal(
      runtime.localCommands[0]?.env.NODE_PATH,
      path.join(repoDir, "node_modules"),
    );
    assert.ok(!["sh", "bash", "cmd", "cmd.exe", "pwsh"].includes(
      runtime.localCommands[0]?.command[0] ?? "",
    ));

    const afterRun = workerStore.getCodexWorkerRun(userId, worker.executionId);
    assert.equal(afterRun?.state, before?.state);
    assert.equal(afterRun?.revision, before?.revision);
    assert.equal(afterRun?.checks?.typecheck?.status, "passed");
    assert.equal(afterRun?.checks?.typecheck?.exitCode, 0);
  });

  test("local source PATH fallback executes tsc without writing node_modules into the worktree", async () => {
    const worker = seedLocalWorker();
    assert.equal(fs.existsSync(path.join(worker.worktreePath, "node_modules")), false);

    const receipt = await checks.runCodexWorkerCheck(
      userId,
      localDelegationId,
      worker.executionId,
      "typecheck",
    );

    assert.equal(receipt.status, "passed");
    assert.equal(receipt.dependencySource, "source");
    assert.match(receipt.stdout, /fixture-tsc/);
    assert.equal(fs.existsSync(path.join(worker.worktreePath, "node_modules")), false);
  });

  test("local worktree dependencies are preferred over the source checkout", async () => {
    const worker = seedLocalWorker();
    const worktreeModules = path.join(worker.worktreePath, "node_modules");
    createFakeTsc(worktreeModules);
    const runtime = localRuntime(() => reply({ stdout: "typecheck ok\n" }));
    const receipt = await checks.runCodexWorkerCheck(
      userId,
      localDelegationId,
      worker.executionId,
      "typecheck",
      runtime,
    );

    assert.equal(receipt.status, "passed");
    assert.equal(receipt.dependencySource, "worktree");
    assert.equal(
      (runtime.localCommands[0]?.env.PATH ?? "").split(path.delimiter)[0],
      path.join(worktreeModules, ".bin"),
    );
    assert.equal(runtime.localCommands[0]?.env.NODE_PATH, worktreeModules);
  });

  test("local dependencies_missing is explicit and does not run npm", async () => {
    const worker = seedLocalWorker("succeeded", {
      delegationId: missingDelegationId,
      hostId: missingHostId,
      workspaceId: missingWorkspaceId,
      repoRoot: missingRepoDir,
    });
    const runtime = localRuntime(() => reply());
    const receipt = await checks.runCodexWorkerCheck(
      userId,
      missingDelegationId,
      worker.executionId,
      "typecheck",
      runtime,
    );

    assert.equal(receipt.status, "dependencies_missing");
    assert.equal(receipt.dependencySource, null);
    assert.equal(receipt.command, "npm run typecheck");
    assert.equal(runtime.localCommands.length, 0);
    assert.equal(
      workerStore.getCodexWorkerRun(userId, worker.executionId)?.checks?.typecheck?.status,
      "dependencies_missing",
    );
  });

  test("local typecheck failure keeps bounded output and diagnostic summary", async () => {
    const worker = seedLocalWorker();
    const oversized = "failure\n".repeat(8_000);
    const runtime = localRuntime(() =>
      reply({
        ok: false,
        code: 2,
        stdout: oversized,
        stderr: oversized,
      }),
    );
    const receipt = await checks.runCodexWorkerCheck(
      userId,
      localDelegationId,
      worker.executionId,
      "typecheck",
      runtime,
    );

    assert.equal(receipt.status, "failed");
    assert.equal(receipt.exitCode, 2);
    assert.equal(receipt.truncated, true);
    assert.ok(
      Buffer.byteLength(receipt.stdout, "utf8") <=
        checks.WORKER_CHECK_OUTPUT_MAX_BYTES,
    );
    assert.ok(
      Buffer.byteLength(receipt.stderr, "utf8") <=
        checks.WORKER_CHECK_OUTPUT_MAX_BYTES,
    );
    assert.ok(receipt.summary.length <= 500);

    const stored = workerStore.getCodexWorkerRun(userId, worker.executionId);
    assert.equal(stored?.checks?.typecheck?.status, "failed");
    assert.equal(stored?.checks?.typecheck?.truncated, true);
  });

  test("local typecheck timeout is explicit and bounded", async () => {
    const worker = seedLocalWorker();
    const runtime = localRuntime(() =>
      reply({
        ok: false,
        code: null,
        stdout: "partial output\n",
        stderr: "deadline exceeded\n",
        timedOut: true,
      }),
    );
    const receipt = await checks.runCodexWorkerCheck(
      userId,
      localDelegationId,
      worker.executionId,
      "typecheck",
      runtime,
    );

    assert.equal(receipt.status, "timed_out");
    assert.equal(receipt.exitCode, null);
    assert.equal(receipt.timeoutMs, 180_000);
    assert.match(receipt.summary, /timed out/i);
  });

  test("unit is an explicit unsupported registry entry, not an invented command", async () => {
    const worker = seedLocalWorker();
    const runtime = localRuntime(() => reply());
    const receipt = await checks.runCodexWorkerCheck(
      userId,
      localDelegationId,
      worker.executionId,
      "unit",
      runtime,
    );

    assert.equal(receipt.status, "unsupported");
    assert.equal(receipt.command, "");
    assert.equal(runtime.localCommands.length, 0);
    assert.match(receipt.summary, /bounded targeted unit-test command/i);
    assert.equal(
      workerStore.getCodexWorkerRun(userId, worker.executionId)?.checks?.unit?.status,
      "unsupported",
    );
  });

  test("non-terminal and cleaned workers are rejected before any command", async () => {
    const runningId = randomUUID();
    seedRun({
      executionId: runningId,
      state: "running",
      branch: branchFor(localDelegationId, runningId),
    });
    const runtime = localRuntime(() => reply());
    await assert.rejects(
      checks.runCodexWorkerCheck(
        userId,
        localDelegationId,
        runningId,
        "typecheck",
        runtime,
      ),
      (error: unknown) =>
        error instanceof checks.DelegationWorkerCheckError &&
        error.status === 409 &&
        error.code === "worker_not_terminal",
    );
    assert.equal(runtime.localCommands.length, 0);

    const cleaned = seedLocalWorker();
    assert.ok(
      workerStore.markCodexWorkerWorktreeCleaned(userId, cleaned.executionId, {
        cleanedAt: Date.now(),
        branch: cleaned.branch,
        removed: true,
      }),
    );
    await assert.rejects(
      checks.runCodexWorkerCheck(
        userId,
        localDelegationId,
        cleaned.executionId,
        "typecheck",
        runtime,
      ),
      (error: unknown) =>
        error instanceof checks.DelegationWorkerCheckError &&
        error.status === 409 &&
        error.code === "already_cleaned",
    );
    assert.equal(runtime.localCommands.length, 0);
  });

  test("an execution id cannot escape the derived worktree path", async () => {
    await assert.rejects(
      checks.runCodexWorkerCheck(
        userId,
        localDelegationId,
        "../../escape",
        "typecheck",
      ),
      (error: unknown) =>
        error instanceof checks.DelegationWorkerCheckError &&
        error.status === 409 &&
        error.code === "worktree_path_invalid",
    );
  });

  test("SSH typecheck uses the recorded worktree and a fixed npm argv", async () => {
    const executionId = randomUUID();
    const branch = branchFor(sshDelegationId, executionId);
    const worktreePath = `/home/dev/.ai-agent-workspace/delegation-worktrees/worker-${executionId}`;
    seedRun({
      executionId,
      state: "succeeded",
      branch,
      delegationId: sshDelegationId,
      hostId: sshHostId,
      workspaceId: sshWorkspaceId,
    });
    const runtime = sshRuntime({ branch, worktreePath });
    const receipt = await checks.runCodexWorkerCheck(
      userId,
      sshDelegationId,
      executionId,
      "typecheck",
      runtime,
    );

    assert.equal(receipt.status, "passed");
    assert.equal(receipt.transport, "ssh");
    assert.equal(receipt.dependencySource, "source");
    assert.equal(
      receipt.command,
      "PATH=<dependency-node_modules-bin>:$PATH npm --prefix <worker-worktree> run typecheck",
    );
    const npm = runtime.commands.find((command) =>
      (command[2] ?? "").includes("aiaw-worker-typecheck"),
    );
    assert.ok(npm);
    assert.deepEqual(npm, [
      "sh",
      "-c",
      npm?.[2],
      "sh",
      "/srv/workspaces/repo/node_modules/.bin",
      "/srv/workspaces/repo/node_modules",
      worktreePath,
    ]);
    assert.ok(
      workerStore.getCodexWorkerRun(userId, executionId)?.checks?.typecheck,
    );
  });

  test("SSH dependencies_missing is explicit and does not invoke npm", async () => {
    const executionId = randomUUID();
    const branch = branchFor(sshDelegationId, executionId);
    const worktreePath = `/home/dev/.ai-agent-workspace/delegation-worktrees/worker-${executionId}`;
    seedRun({
      executionId,
      state: "succeeded",
      branch,
      delegationId: sshDelegationId,
      hostId: sshHostId,
      workspaceId: sshWorkspaceId,
    });
    const runtime = sshRuntime({
      branch,
      worktreePath,
      dependencySource: "missing",
    });
    const receipt = await checks.runCodexWorkerCheck(
      userId,
      sshDelegationId,
      executionId,
      "typecheck",
      runtime,
    );

    assert.equal(receipt.status, "dependencies_missing");
    assert.equal(receipt.dependencySource, null);
    assert.equal(
      runtime.commands.some((command) =>
        (command[2] ?? "").includes("aiaw-worker-typecheck"),
      ),
      false,
    );
  });

  test("SSH worktree dependencies are preferred when present", async () => {
    const executionId = randomUUID();
    const branch = branchFor(sshDelegationId, executionId);
    const worktreePath = `/home/dev/.ai-agent-workspace/delegation-worktrees/worker-${executionId}`;
    seedRun({
      executionId,
      state: "succeeded",
      branch,
      delegationId: sshDelegationId,
      hostId: sshHostId,
      workspaceId: sshWorkspaceId,
    });
    const runtime = sshRuntime({
      branch,
      worktreePath,
      dependencySource: "worktree",
    });
    const receipt = await checks.runCodexWorkerCheck(
      userId,
      sshDelegationId,
      executionId,
      "typecheck",
      runtime,
    );

    assert.equal(receipt.status, "passed");
    assert.equal(receipt.dependencySource, "worktree");
    const npm = runtime.commands.find((command) =>
      (command[2] ?? "").includes("aiaw-worker-typecheck"),
    );
    assert.equal(npm?.[4], `${worktreePath}/node_modules/.bin`);
    assert.equal(npm?.[5], `${worktreePath}/node_modules`);
  });

  test("a remote worktree whose Git root escapes its derived path is rejected", async () => {
    const executionId = randomUUID();
    const branch = branchFor(sshDelegationId, executionId);
    const worktreePath = `/home/dev/.ai-agent-workspace/delegation-worktrees/worker-${executionId}`;
    seedRun({
      executionId,
      state: "succeeded",
      branch,
      delegationId: sshDelegationId,
      hostId: sshHostId,
      workspaceId: sshWorkspaceId,
    });
    const runtime = sshRuntime({
      branch,
      worktreePath,
      topLevel: "/srv/escaped-repository",
    });

    await assert.rejects(
      checks.runCodexWorkerCheck(
        userId,
        sshDelegationId,
        executionId,
        "typecheck",
        runtime,
      ),
      (error: unknown) =>
        error instanceof checks.DelegationWorkerCheckError &&
        error.status === 409 &&
        error.code === "worktree_path_conflict",
    );
    assert.equal(
      runtime.commands.some((command) => command.includes("typecheck")),
      false,
    );
  });
});
