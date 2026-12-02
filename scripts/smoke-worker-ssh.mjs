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

  {
    const remoteFixture = `${remoteRoot}/fake-codex-shell`;
    const remoteOk = `${remoteRoot}/fake-ok`;
    const remoteCancel = `${remoteRoot}/fake-cancel`;
    const wrapper = (mode) =>
      `#!/bin/sh\nFAKE_CODEX_WORKER_MODE=${mode} exec sh ${shellQuote(remoteFixture)} "$@"\n`;
    const shellFixture = `#!/bin/sh
set -u
mode="\${FAKE_CODEX_WORKER_MODE:-ok}"
out=""
cwd=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -C) cwd="$2"; shift 2 ;;
    *) shift ;;
  esac
done
if [ "$mode" = "cancel" ]; then
  printf 'worker waiting for cancellation\\n'
  trap 'exit 0' TERM
  while :; do sleep 1; done
fi
prompt_bytes=$(wc -c)
printf 'worker cwd=%s\\n' "$cwd"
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
    ].join("\n");
    const installed = serviceRunner.run(["sh", "-c", installScript], { timeoutMs: 30_000 });
    assert.equal(installed.status, 0, String(installed.stderr ?? "fixture install failed"));

    const dataDir = await makeTempDir("aiaw-worker-ssh-data-");
    process.env.CODEX_HUB_DATA = dataDir;
    db = await import("../server/dist/db.js");
    supervisor = await import("../server/dist/delegationSupervisor.js");
    workerResult = await import("../server/dist/delegationWorkerResult.js");

    const userId = "worker-ssh-smoke";
    const agentId = "worker-ssh-agent";
    db.createUser({
      id: userId,
      username: "worker-ssh-smoke",
      passwordHash: "fixture",
      role: "admin",
    });
    db.insertAgent(userId, agentId, "Worker SSH planner", "fixture-token-hash");

    function insertDelegation(suffix, codexBin) {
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
        cwd: remoteRoot,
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
        hostRoot: remoteRoot,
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
        targetWorkspaceRoot: remoteRoot,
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
