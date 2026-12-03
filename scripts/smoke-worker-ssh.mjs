import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createWslRunner } from "./fixtures/ssh-service/remote-harness.mjs";
import {
  startWslSshdFixture,
  stopWslSshdFixture,
} from "./fixtures/ssh-service/wsl-sshd-fixture.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const distro = process.env.AIAW_WSL_DISTRO || "Ubuntu-24.04";

function hasDistro() {
  if (process.platform !== "win32") return false;
  const result = spawnSync("wsl.exe", ["-l", "-q"], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 15_000,
  });
  if (result.error || result.status !== 0) return false;
  return String(result.stdout ?? "")
    .replaceAll("\u0000", "")
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .includes(distro);
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

async function waitFor(check, label, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(50);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function remotePathExists(runner, remotePath) {
  const result = runner.run(
    [
      "sh",
      "-c",
      `if test -e ${shellQuote(remotePath)}; then printf 'present'; else printf 'absent'; fi`,
    ],
    { timeoutMs: 15_000 },
  );
  if (result.error) throw result.error;
  const state = String(result.stdout ?? "").trim();
  assert.equal(result.status, 0, String(result.stderr ?? "remote path probe failed"));
  assert.match(state, /^(present|absent)$/, "remote path probe returned an unexpected answer");
  return state === "present";
}

if (!hasDistro()) {
  console.log(`Worker SSH smoke skipped: WSL distro ${distro} is unavailable.`);
  process.exit(0);
}

const tempBase = await realpath(tmpdir());
const tempDirs = [];

async function makeTempDir(prefix) {
  const dir = await mkdtemp(path.join(tempBase, prefix));
  tempDirs.push(dir);
  return dir;
}

async function removeTempDirs() {
  for (const target of tempDirs.splice(0)) {
    if (!fs.existsSync(target)) continue;
    const resolved = await realpath(target);
    assert.equal(path.dirname(resolved), tempBase, "temp directory left the OS temp root");
    assert.match(path.basename(resolved), /^aiaw-worker-ssh-/);
    await rm(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

let fixtureState = null;
let db = null;
let supervisor = null;
let workerResult = null;
let cleanup = null;
let skipped = false;
let passed = false;
let failure = null;

try {
  fixtureState = await startWslSshdFixture({
    distro,
    allowTcpForwarding: false,
    timeoutMs: 90_000,
  });
  const remoteRoot = fixtureState.remoteRoot;
  const sshRunner = createWslRunner({ distro, user: fixtureState.sshUser });
  const serviceRunner = createWslRunner({ distro, user: fixtureState.serviceUser });
  const repoRoot = path.posix.join(remoteRoot, "repo");

  {
    const remoteFixture = `${remoteRoot}/fake-codex-shell`;
    const remoteOk = `${remoteRoot}/fake-ok`;
    const remoteCancel = `${remoteRoot}/fake-cancel`;
    const remoteWrite = `${remoteRoot}/fake-write`;
    const wrapper = (mode) =>
      `#!/bin/sh\nFAKE_CODEX_WORKER_MODE=${mode} exec sh ${shellQuote(remoteFixture)} "$@"\n`;
    const shellFixture = `#!/bin/sh
set -u
mode="\${FAKE_CODEX_WORKER_MODE:-ok}"
out=""
cwd=""
sandbox=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -C) cwd="$2"; shift 2 ;;
    -s) sandbox="$2"; shift 2 ;;
    *) shift ;;
  esac
done
if [ "$mode" = "cancel" ]; then
  printf 'worker waiting for cancellation\\n'
  trap 'exit 0' TERM
  while :; do sleep 1; done
fi
if [ "$mode" = "write" ] && [ -n "$cwd" ]; then
  if [ "$sandbox" != "workspace-write" ]; then
    printf 'worker sandbox=%s\\n' "$sandbox" >&2
    exit 2
  fi
  mkdir -p "$cwd/.ai-agent-workspace"
  printf 'ssh worker write marker\\n' > "$cwd/.ai-agent-workspace/ssh-worker-write.txt"
  sleep 1
fi
prompt_bytes=$(wc -c)
printf 'worker cwd=%s\\n' "$cwd"
printf 'worker sandbox=%s\\n' "$sandbox"
printf 'worker prompt bytes=%s\\n' "$prompt_bytes"
printf 'debug api_key=fixture-secret-value\\n'
printf 'Authorization: Bearer fixture-secret-token\\n'
printf 'tokens used\\n1,234\\n'
if [ -n "$out" ]; then
  mkdir -p "$(dirname "$out")"
  {
    printf '# fixture result\\n\\nstatus: succeeded\\nchanged_files: []\\ncommands: [fixture]\\ntests: [fixture]\\n\\n'
    index=1
    while [ "$index" -le 40 ]; do
      printf '- fixture detail %s\\n' "$index"
      index=$((index + 1))
    done
  } > "$out"
fi
exit 0
`;
    const installScript = [
      "set -eu",
      `printf '%s' '${Buffer.from(shellFixture).toString("base64")}' | base64 -d > ${shellQuote(remoteFixture)}`,
      `chmod 0755 ${shellQuote(remoteFixture)}`,
      `printf '%s' '${Buffer.from(wrapper("ok")).toString("base64")}' | base64 -d > ${shellQuote(remoteOk)}`,
      `chmod 0755 ${shellQuote(remoteOk)}`,
      `printf '%s' '${Buffer.from(wrapper("cancel")).toString("base64")}' | base64 -d > ${shellQuote(remoteCancel)}`,
      `chmod 0755 ${shellQuote(remoteCancel)}`,
      `printf '%s' '${Buffer.from(wrapper("write")).toString("base64")}' | base64 -d > ${shellQuote(remoteWrite)}`,
      `chmod 0755 ${shellQuote(remoteWrite)}`,
      `repo=${shellQuote(repoRoot)}`,
      `ssh_user=${shellQuote(fixtureState.sshUser)}`,
      'case "$repo" in /tmp/aiaw-wsl-sshd-*/repo) ;; *) echo "refusing unsafe repo path" >&2; exit 64 ;; esac',
      'test ! -e "$repo"',
      'install -d -m 0700 "$repo"',
      'git -C "$repo" init -q',
      'git -C "$repo" config user.email worker-smoke@example.com',
      'git -C "$repo" config user.name "Worker Smoke"',
      'printf "fixture\\n" > "$repo/README.md"',
      'git -C "$repo" add README.md',
      'git -C "$repo" commit -q -m initial',
      'git -C "$repo" branch -M main',
      'chown -R "$ssh_user" "$repo"',
    ].join("\n");
    const installed = serviceRunner.run(["sh", "-c", installScript], { timeoutMs: 30_000 });
    assert.equal(installed.status, 0, String(installed.stderr ?? "fixture install failed"));

    const dataDir = await makeTempDir("aiaw-worker-ssh-data-");
    process.env.CODEX_HUB_DATA = dataDir;
    db = await import("../server/dist/db.js");
    supervisor = await import("../server/dist/delegationSupervisor.js");
    workerResult = await import("../server/dist/delegationWorkerResult.js");
    cleanup = await import("../server/dist/delegationWorkerCleanup.js");
    const review = await import("../server/dist/delegationWorkerReview.js");

    const userId = "worker-ssh-smoke";
    const agentId = "worker-ssh-agent";
    db.createUser({
      id: userId,
      username: "worker-ssh-smoke",
      passwordHash: "fixture",
      role: "admin",
    });
    db.insertAgent(userId, agentId, "Worker SSH planner", "fixture-token-hash");

    function insertDelegation(suffix, codexBin, workspaceRoot = remoteRoot) {
      const delegationId = `worker-ssh-${suffix}`;
      const hostId = `worker-ssh-host-${suffix}`;
      const workspaceId = `worker-ssh-workspace-${suffix}`;
      db.insertHost(userId, hostId, {
        name: `Worker SSH ${suffix} host`,
        kind: "ssh",
        sshTarget: `${fixtureState.sshUser}@127.0.0.1`,
        sshPort: fixtureState.port,
        sshKeyPath: fixtureState.privateKeyPath,
        sshKnownHostsPath: fixtureState.knownHostsPath,
        codexBin,
        enabled: true,
      });
      db.insertWorkspace({
        id: workspaceId,
        userId,
        projectId: null,
        hostId,
        cwd: workspaceRoot,
        branch: "main",
        kind: "checkout",
        parentWorkspaceId: null,
      });
      const now = Date.now();
      db.savePathMapping({
        userId,
        hostId,
        workspaceId,
        localRoot: null,
        hostRoot: workspaceRoot,
        state: "verified",
        platform: "posix",
        caseSensitivity: "sensitive",
        homePath: null,
        verifiedAt: now,
        errorCode: null,
        error: null,
      });
      db.insertDelegation({
        id: delegationId,
        userId,
        sourceAgentId: agentId,
        targetProviderId: "codex",
        targetHostId: hostId,
        targetWorkspaceId: workspaceId,
        targetWorkspaceRoot: workspaceRoot,
        taskPrompt: "ssh worker smoke",
        permission: "workspace",
        acceptanceCommands: [],
        acceptanceProfileIds: [],
        dependsOn: [],
        status: "planned",
        timeoutSeconds: 600,
        expiresAt: now + 10 * 60_000,
        canceledAt: null,
      });
      db.insertDelegationDispatchIntent({
        delegationId,
        userId,
        status: "queued_for_confirmation",
        blockers: [],
      });
      assert.ok(db.confirmDelegationDispatchIntent(userId, delegationId));
      return delegationId;
    }

    const okDelegationId = insertDelegation("ok", remoteOk);
    const started = await supervisor.startCodexWorker(userId, okDelegationId, {
      taskPrompt: "ssh worker smoke",
    });
    assert.equal(started.execution.state, "running");
    try {
      await waitFor(
        () => supervisor.getWorkerSnapshot(userId, okDelegationId)?.execution.state === "succeeded",
        "SSH worker success",
      );
    } catch (error) {
      const failed = supervisor.getWorkerSnapshot(userId, okDelegationId);
      console.error("SSH worker debug:", {
        state: failed?.execution.state,
        error: failed?.execution.error,
        stdout: supervisor
          .readWorkerLog(userId, okDelegationId, started.execution.executionId, "stdout")
          .text,
        stderr: supervisor
          .readWorkerLog(userId, okDelegationId, started.execution.executionId, "stderr")
          .text,
      });
      throw error;
    }

    const snapshot = supervisor.getWorkerSnapshot(userId, okDelegationId);
    assert.ok(snapshot);
    assert.equal(snapshot.execution.state, "succeeded");
    assert.equal(snapshot.worker?.tokensUsed, 1234);
    assert.match(String(snapshot.execution.result?.summary ?? ""), /fixture result/);

    const executionId = snapshot.execution.executionId;
    const stdout = supervisor.readWorkerLog(userId, okDelegationId, executionId, "stdout");
    assert.match(stdout.text, /tokens used/);
    assert.equal(stdout.text.includes(remoteRoot), false, "stdout leaked the remote root");
    assert.equal(stdout.text.includes("fixture-secret"), false, "stdout leaked a fixture secret");

    const result = supervisor.readWorkerLog(userId, okDelegationId, executionId, "result");
    assert.match(result.text, /^worker-result-v1/);
    const parsed = workerResult.parseWorkerResult(result.text);
    assert.ok(parsed, "worker result did not parse");
    assert.equal(parsed.tokensUsed, 1234);

    const remoteWorkerDir = path.posix.join(
      remoteRoot,
      "..",
      `aiaw-codex-worker-${executionId}`,
    );
    await waitFor(
      async () => !(await remotePathExists(sshRunner, remoteWorkerDir)),
      "remote worker directory removal",
      15_000,
    );
    assert.equal(
      snapshot.worker?.readonlyFallback,
      true,
      "a non-repository SSH workspace must fall back to read-only",
    );
    assert.equal(snapshot.worker?.worktree, null);

    const writeDelegationId = insertDelegation("write", remoteWrite, repoRoot);
    const writeStarted = await supervisor.startCodexWorker(userId, writeDelegationId, {
      taskPrompt: "ssh worker write smoke",
    });
    assert.equal(writeStarted.execution.state, "running");
    const writeExecutionId = writeStarted.execution.executionId;
    const writeWorktreePath = path.posix.join(
      "/tmp",
      "aiaw-worker-worktrees",
      `worker-${writeExecutionId}`,
    );
    const marker = ".ai-agent-workspace/ssh-worker-write.txt";
    await waitFor(
      () => remotePathExists(sshRunner, path.posix.join(writeWorktreePath, marker)),
      "remote worker marker inside its worktree",
    );
    await waitFor(
      () =>
        supervisor.getWorkerSnapshot(userId, writeDelegationId)?.execution.state ===
        "succeeded",
      "SSH writable worker success",
    );
    const writeSnapshot = supervisor.getWorkerSnapshot(userId, writeDelegationId);
    assert.ok(writeSnapshot);
    assert.equal(writeSnapshot.worker?.readonlyFallback, false);
    const worktree = writeSnapshot.worker?.worktree;
    assert.ok(worktree, "a writable SSH worker must report a remote worktree");
    assert.match(worktree.branch, /^aiaw\/worker-/);
    assert.equal(worktree.baseBranch, "main");
    const writeStdout = supervisor.readWorkerLog(
      userId,
      writeDelegationId,
      writeExecutionId,
      "stdout",
    );
    assert.match(writeStdout.text, /worker sandbox=workspace-write/);
    assert.ok(
      worktree.changedFiles.includes(marker),
      "remote worktree evidence should include the write marker",
    );
    assert.ok(
      writeSnapshot.execution.result?.changedFiles.includes(marker),
      "the bounded runtime result should carry the remote changed file",
    );
    assert.equal(
      await remotePathExists(sshRunner, path.posix.join(repoRoot, marker)),
      false,
      "the source checkout must not contain the worker marker",
    );
    assert.equal(
      await remotePathExists(sshRunner, writeWorktreePath),
      true,
      "the remote worktree must persist after success so the user can review it",
    );
    await assert.rejects(
      () => review.createWorkerReviewSnapshot(userId, writeDelegationId, writeExecutionId),
      (error) =>
        error instanceof review.DelegationWorkerReviewError &&
        error.status === 409 &&
        error.code === "platform_unsupported",
    );
    const candidateRefs = sshRunner.run(
      [
        "git",
        "-C",
        repoRoot,
        "for-each-ref",
        "--format=%(refname)",
        "refs/heads/aiaw/candidate-*",
      ],
      { timeoutMs: 15_000 },
    );
    if (candidateRefs.error) throw candidateRefs.error;
    assert.equal(
      String(candidateRefs.stdout ?? "").trim(),
      "",
      "SSH review refusal must not create a fake candidate ref",
    );
    const cleaned = await cleanup.cleanupCodexWorkerWorktree(
      userId,
      writeDelegationId,
      writeExecutionId,
    );
    assert.equal(cleaned.ok, true);
    assert.equal(cleaned.branch, worktree.branch);
    assert.equal(cleaned.removed, true);
    const cleanedSnapshot = supervisor.getWorkerSnapshot(userId, writeDelegationId);
    assert.equal(cleanedSnapshot?.execution.worktreeCleanup?.branch, worktree.branch);
    assert.equal(cleanedSnapshot?.execution.worktreeCleanup?.removed, true);
    assert.equal(cleanedSnapshot?.execution.worktreeCleanup?.state, "completed");
    await assert.rejects(
      () =>
        cleanup.cleanupCodexWorkerWorktree(userId, writeDelegationId, writeExecutionId),
      (error) =>
        error instanceof cleanup.DelegationWorkerCleanupError &&
        error.status === 409 &&
        error.code === "already_cleaned",
    );
    await waitFor(
      async () => !(await remotePathExists(sshRunner, writeWorktreePath)),
      "explicit remote worktree cleanup",
      15_000,
    );
    const branchExists = () => {
      const probe = sshRunner.run(
        ["git", "-C", repoRoot, "rev-parse", "--verify", `${worktree.branch}^{commit}`],
        { timeoutMs: 15_000 },
      );
      if (probe.error) throw probe.error;
      return probe.status === 0;
    };
    await waitFor(
      () => !branchExists(),
      "remote worker branch removal",
      15_000,
    );
    assert.equal(branchExists(), false, "the remote worker branch should be deleted");
    const worktreeList = sshRunner.run(
      ["git", "-C", repoRoot, "worktree", "list", "--porcelain"],
      { timeoutMs: 15_000 },
    );
    if (worktreeList.error) throw worktreeList.error;
    assert.equal(
      String(worktreeList.stdout ?? "").includes(writeWorktreePath),
      false,
      "the removed worktree should not remain registered",
    );

    const cancelDelegationId = insertDelegation("cancel", remoteCancel);
    const cancelStarted = await supervisor.startCodexWorker(userId, cancelDelegationId, {
      taskPrompt: "ssh worker cancel smoke",
    });
    const cancelExecutionId = cancelStarted.execution.executionId;
    await waitFor(
      () =>
        supervisor
          .readWorkerLog(userId, cancelDelegationId, cancelExecutionId, "stdout")
          .text.includes("waiting for cancellation"),
      "SSH worker waiting output",
    );
    const cancelRequested = supervisor.cancelCodexWorker(
      userId,
      cancelDelegationId,
      cancelExecutionId,
    );
    assert.equal(cancelRequested.execution.state, "cancel_requested");
    await waitFor(
      () =>
        supervisor.getWorkerSnapshot(userId, cancelDelegationId)?.execution.state === "canceled",
      "SSH worker cancellation",
    );

    const cancelPids = () => {
      const result = sshRunner.run(
        ["sh", "-c", "pgrep -af fake-codex-shell || true"],
        { timeoutMs: 15_000 },
      );
      if (result.error) throw result.error;
      assert.equal(result.status, 0, String(result.stderr ?? "remote process probe failed"));
      return String(result.stdout ?? "")
        .split(/\r?\n/)
        .filter((line) => line.includes("fake-codex-shell"));
    };
    await waitFor(() => cancelPids().length === 0, "remote cancel worker exit", 15_000);
    assert.deepEqual(cancelPids(), [], "a cancel fixture process survived the worker cancellation");

    const cancelRemoteDir = path.posix.join(
      remoteRoot,
      "..",
      `aiaw-codex-worker-${cancelExecutionId}`,
    );
    await waitFor(
      async () => !(await remotePathExists(sshRunner, cancelRemoteDir)),
      "remote cancel worker directory removal",
      15_000,
    );

    passed = true;
  }
} catch (error) {
  failure = error;
} finally {
  if (supervisor) {
    try {
      await supervisor.stopDelegationSupervisor(1_000);
    } catch (error) {
      failure ??= error;
    }
  }
  if (db) {
    try {
      db.db.close();
    } catch (error) {
      failure ??= error;
    }
  }
  if (fixtureState) {
    try {
      await stopWslSshdFixture(fixtureState);
    } catch (error) {
      failure ??= error;
    }
  }
  try {
    await removeTempDirs();
  } catch (error) {
    failure ??= error;
  }
}

if (failure) {
  console.error(`Worker SSH smoke failed: ${failure instanceof Error ? failure.message : failure}`);
  if (failure instanceof Error && failure.stack) console.error(failure.stack);
  process.exitCode = 1;
} else if (passed) {
  console.log(
    "Worker SSH smoke passed: remote worker success, tokens, redacted stdout, result, cleanup and cancel.",
  );
} else if (!skipped) {
  console.log("Worker SSH smoke finished without running the scenario.");
}
