import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  createWslRunner,
  installFixtureSource,
  removeRemoteRunRoot,
  resolveRemoteRunRoot,
} from "./fixtures/ssh-service/remote-harness.mjs";
import {
  cancelHostExecutorExecution,
  executeHostExecutorRequest,
  pollHostExecutorEvents,
} from "../server/src/hostExecutor.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtureSource = path.join(
  here,
  "fixtures",
  "ssh-service",
  "structured_host_executor_fixture.py",
);
const distro = process.env.AIAW_WSL_DISTRO || "Ubuntu-24.04";
const python = process.env.PYTHON || "python3";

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

class JsonLinesConnection {
  #nextId = 1;
  #pending = new Map();
  #buffer = "";
  #closed = null;

  constructor(child) {
    this.child = child;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => this.#read(chunk));
    child.once("exit", (code, signal) => {
      this.#closed = new Error(`fixture exited (code=${code}, signal=${signal ?? "none"})`);
      for (const pending of this.#pending.values()) pending.reject(this.#closed);
      this.#pending.clear();
    });
  }

  request(method, params) {
    if (this.#closed) return Promise.reject(this.#closed);
    const id = String(this.#nextId++);
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      try {
        this.child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      } catch (error) {
        this.#pending.delete(id);
        reject(error);
      }
    });
  }

  #read(chunk) {
    this.#buffer += chunk;
    let newline;
    while ((newline = this.#buffer.indexOf("\n")) >= 0) {
      const line = this.#buffer.slice(0, newline).trim();
      this.#buffer = this.#buffer.slice(newline + 1);
      if (!line) continue;
      let frame;
      try {
        frame = JSON.parse(line);
      } catch (error) {
        this.#fail(error instanceof Error ? error : new Error("invalid fixture response"));
        return;
      }
      const pending = this.#pending.get(String(frame.id));
      if (!pending) continue;
      this.#pending.delete(String(frame.id));
      if (frame.error) {
        const error = new Error(frame.error.message || "fixture request failed");
        error.code = frame.error.code;
        pending.reject(error);
      } else {
        pending.resolve(frame.result);
      }
    }
  }

  #fail(error) {
    if (this.#closed) return;
    this.#closed = error;
    for (const pending of this.#pending.values()) pending.reject(error);
    this.#pending.clear();
    try {
      this.child.kill();
    } catch {}
  }

  async close() {
    if (this.#closed) return;
    this.child.stdin.end("shutdown\n");
    await new Promise((resolve) => this.child.once("exit", resolve));
  }
}

function requestFor(executionId, taskPrompt = "fixture:succeed") {
  return {
    version: "host-executor-v1",
    executionId,
    delegationId: `delegation-${executionId}`,
    hostId: "host-1",
    providerId: "codex",
    workspace: { id: "workspace-1", rootDigest: "a".repeat(64) },
    worktree: { branch: "main", directoryId: "wt-1" },
    policy: {
      permission: "workspace",
      taskPrompt,
      acceptanceProfileIds: [],
      deadline: Date.now() + 60_000,
      cancelEpoch: 0,
    },
  };
}

function dependencies(connection, executionId) {
  let run = null;
  const runtimeStore = {
    insert(input) {
      run = {
        executionId: input.executionId,
        userId: input.userId,
        delegationId: input.delegationId,
        providerId: input.providerId,
        hostId: input.hostId,
        workspaceId: input.workspaceId,
        state: "queued",
        revision: 0,
        cancelEpoch: input.cancelEpoch ?? 0,
        nativeRunId: null,
        adapterVersion: input.adapterVersion,
	        capabilityEvidence: input.capabilityEvidence ?? null,
        result: null,
        errorCode: null,
        error: null,
        startedAt: null,
        endedAt: null,
        createdAt: 1,
        updatedAt: 1,
      };
      return run;
    },
    get(_userId, id) {
      return id === executionId ? run : null;
    },
    transition(input) {
      if (!run || run.revision !== input.expectedRevision || !input.expectedStates.includes(run.state)) {
        return null;
      }
      run = {
        ...run,
        state: input.nextState,
        revision: run.revision + 1,
        updatedAt: input.now ?? 1,
        ...(input.patch ?? {}),
      };
      return run;
    },
  };
  return {
    authenticatedUserId: "user-1",
    resolver: {
      async resolve() {
        return {
          userId: "user-1",
          hostId: "host-1",
          workspaceId: "workspace-1",
          workspaceRootDigest: "a".repeat(64),
          worktreeBranch: "main",
          worktreeDirectoryId: "wt-1",
        };
      },
    },
    runtimeStore,
    connection,
	    runtimeCapabilities: {
	      revision: "provider-runtime-capabilities-v1",
	      providerId: "codex",
	      hostId: "host-1",
	      hostUpdatedAt: 10,
	      adapterId: "codex-native-structured",
	      adapterVersion: "fixture-v1",
	      capabilities: {
	        start: "supported",
	        events: "supported",
	        cancel: "supported",
	        collect: "supported",
	      },
	      source: "test-fixture",
	      observedAt: 10,
	    },
	    allowTestFixtureCapabilities: true,
    now: 10,
  };
}

test("WSL structured HostExecutor fixture covers lifecycle and fail-closed fields", {
  skip: !hasDistro(),
}, async () => {
  const runner = createWslRunner({ distro });
  const remoteBase = `/tmp/aiaw-structured-host-${randomBytes(8).toString("hex")}`;
  runner.run(["mkdir", "-p", remoteBase]);
  const remoteRoot = resolveRemoteRunRoot({
    runner,
    baseDir: remoteBase,
    runId: "0123456789abcdef",
  });
  const fixturePath = await installFixtureSource({
    runner,
    remoteRoot,
    sourcePath: fixtureSource,
  });
  const child = runner.spawn([python, fixturePath], { env: process.env });
  const connection = new JsonLinesConnection(child);
  try {
    const successDeps = dependencies(connection, "exec-success");
    const success = await executeHostExecutorRequest(
      requestFor("exec-success"),
      successDeps,
    );
    assert.equal(success.state, "running");
    const completed = await pollHostExecutorEvents("exec-success", undefined, successDeps);
    assert.equal(completed.run.state, "succeeded");
    assert.deepEqual(completed.run.result?.changedFiles, ["fixture/result.txt"]);

    const cancelDeps = dependencies(connection, "exec-cancel");
    const cancelRequest = requestFor("exec-cancel", "fixture:cancel");
    const pending = await executeHostExecutorRequest(cancelRequest, cancelDeps);
    assert.equal(pending.state, "running");
    const cancelRequested = await cancelHostExecutorExecution("exec-cancel", cancelDeps);
    assert.equal(cancelRequested.state, "cancel_requested");
    const canceled = await pollHostExecutorEvents("exec-cancel", undefined, cancelDeps);
    assert.equal(canceled.run.state, "canceled");

    await assert.rejects(
      executeHostExecutorRequest(
        { ...requestFor("exec-forged"), command: ["sh", "-c", "rm -rf /"] },
        dependencies(connection, "exec-forged"),
      ),
      /unsupported fields: command/,
    );
  } finally {
    await connection.close();
    await removeRemoteRunRoot({ runner, runRoot: remoteRoot }).catch(() => {});
    runner.run(["rmdir", remoteBase]);
  }
});

test("WSL structured HostExecutor transport loss settles outcome_unknown", {
  skip: !hasDistro(),
}, async () => {
  const runner = createWslRunner({ distro });
  const remoteBase = `/tmp/aiaw-structured-host-${randomBytes(8).toString("hex")}`;
  runner.run(["mkdir", "-p", remoteBase]);
  const remoteRoot = resolveRemoteRunRoot({
    runner,
    baseDir: remoteBase,
    runId: "fedcba9876543210",
  });
  const fixturePath = await installFixtureSource({
    runner,
    remoteRoot,
    sourcePath: fixtureSource,
  });
  const child = runner.spawn([python, fixturePath], { env: process.env });
  const connection = new JsonLinesConnection(child);
  const deps = dependencies(connection, "exec-disconnect");
  try {
    const started = await executeHostExecutorRequest(
      requestFor("exec-disconnect", "fixture:waiting"),
      deps,
    );
    assert.equal(started.state, "running");
    child.kill();
    await new Promise((resolve) => child.once("exit", resolve));
    const result = await pollHostExecutorEvents("exec-disconnect", undefined, deps);
    assert.equal(result.run.state, "outcome_unknown");
    assert.equal(result.run.errorCode, "adapter_disconnected");
  } finally {
    await removeRemoteRunRoot({ runner, runRoot: remoteRoot }).catch(() => {});
    runner.run(["rmdir", remoteBase]);
  }
});
