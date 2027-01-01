import assert from "node:assert/strict";
import test from "node:test";
import {
  clearHostDirectSshExec,
  execRemoteShellWithSshFallback,
  hostPrefersDirectSshExec,
  isCommandExecSandboxError,
} from "../src/rpc/sshExecFallback.js";
import { REMOTE_BOOTSTRAP_PATH_ENTRIES } from "../src/rpc/remotePathBootstrap.js";
import {
  buildLocalAgyReadResult,
  createLocalAgyTranscriptState,
  applyLocalAgyTranscriptLine,
} from "../src/sessions/localAgyTranscript.js";
import { rememberSummary } from "../src/sessions/cache.js";
import { ensureAcpSessionForMessage } from "../src/providers/agy/acpHydrate.js";
import type { HostConnection } from "../src/rpc/host-connection.js";
import type { HostRow } from "../src/db.js";

test("v0.1.84: isCommandExecSandboxError detects bwrap and namespace errors", () => {
  assert.equal(
    isCommandExecSandboxError(
      "bwrap: No permissions to create new namespace, likely because the kernel does not allow non-privileged user namespaces.",
    ),
    true,
  );
  assert.equal(isCommandExecSandboxError("Operation not permitted"), true);
  assert.equal(isCommandExecSandboxError("ls: cannot access /tmp/missing"), false);
  assert.equal(isCommandExecSandboxError(""), false);
});

test("v0.1.84: execRemoteShellWithSshFallback memoizes sandboxed SSH hosts and falls back", async () => {
  const hostId = "test-bwrap-host-v0184";
  clearHostDirectSshExec(hostId);
  assert.equal(hostPrefersDirectSshExec(hostId), false);
  let rpcCalls = 0;
  const fakeConnection = {
    host: {
      id: hostId,
      config: {
        kind: "ssh",
        name: "zgca-test",
        sshTarget: "127.0.0.1",
        sshPort: 1,
      },
    },
    async request() {
      rpcCalls += 1;
      return {
        exitCode: 1,
        stdout: "",
        stderr: "bwrap: No permissions to create new namespace",
      };
    },
  } as unknown as HostConnection;

  const first = await execRemoteShellWithSshFallback(fakeConnection, "echo hi", {
    timeoutMs: 1_500,
  });
  assert.equal(rpcCalls, 1);
  assert.equal(first.via, "ssh");
  assert.equal(hostPrefersDirectSshExec(hostId), true);

  // Second call goes directly to SSH without paying another RPC round trip.
  const second = await execRemoteShellWithSshFallback(fakeConnection, "echo hi", {
    timeoutMs: 1_500,
  });
  assert.equal(rpcCalls, 1);
  assert.equal(second.via, "ssh");
  clearHostDirectSshExec(hostId);
});

test("execRemoteShellWithSshFallback applies the RPC stdout bound and reports overflow", async () => {
  const hostId = "test-bounded-exec-host";
  clearHostDirectSshExec(hostId);
  const fakeConnection = {
    host: {
      id: hostId,
      config: { kind: "ssh", name: "bounded", sshTarget: "127.0.0.1", sshPort: 1 },
    },
    async request() {
      return { exitCode: 0, stdout: "x".repeat(1024), stderr: "" };
    },
  } as unknown as HostConnection;

  const result = await execRemoteShellWithSshFallback(fakeConnection, "fixture", {
    timeoutMs: 1_500,
    stdoutLimitBytes: 8,
  });

  assert.equal(result.via, "rpc");
  assert.equal(result.ok, true);
  assert.equal(result.stdout, "xxxxxxxx");
  assert.equal(result.stdoutOverflow, true);
});

test("v0.1.84: buildLocalAgyReadResult protects real titles on truncated transcripts and sets hasOlder", () => {
  const state = createLocalAgyTranscriptState("12345678-abcd-ef01-2345-6789abcdef01", {
    title: "",
    preview: "DB preview title",
    cwd: "/homes/demo/project",
  });
  applyLocalAgyTranscriptLine(
    state,
    JSON.stringify({
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      step_index: 5,
      content: "都暂不加入",
      timestamp: 1_700_000_000_000,
    }),
  );

  // Truncated transcript with headTitle must preserve original headTitle and report hasOlder.
  const withHead = buildLocalAgyReadResult(
    state,
    { mtimeMs: 1_700_000_000_000, size: 500_000 },
    { truncated: true, headTitle: "你直接合并分支，开始按计划执行" },
  );
  assert.equal(withHead.session.title, "你直接合并分支，开始按计划执行");
  assert.equal(withHead.hasOlder, true);

  // Truncated transcript without headTitle falls back to dbMeta.preview before mid-chat userTitle.
  const withPreview = buildLocalAgyReadResult(
    state,
    { mtimeMs: 1_700_000_000_000, size: 500_000 },
    { truncated: true, headTitle: null },
  );
  assert.equal(withPreview.session.title, "DB preview title");
  assert.equal(withPreview.hasOlder, true);

  // Non-truncated transcript still prefers the first user prompt.
  const untruncated = buildLocalAgyReadResult(
    state,
    { mtimeMs: 1_700_000_000_000, size: 2_000 },
    { truncated: false },
  );
  assert.equal(untruncated.session.title, "都暂不加入");
  assert.equal(untruncated.hasOlder, undefined);
});

test("v0.1.84: REMOTE_BOOTSTRAP_PATH_ENTRIES preserves existing paths and adds conda bins", () => {
  for (const required of [
    "$HOME/.local/bin",
    "$HOME/.agy/bin",
    "$HOME/.claude/local",
    "$HOME/.npm-global/bin",
    "$HOME/.bun/bin",
    "$HOME/miniconda3/bin",
    "$HOME/anaconda3/bin",
    "$HOME/miniforge3/bin",
    "/opt/conda/bin",
  ]) {
    assert.ok(
      REMOTE_BOOTSTRAP_PATH_ENTRIES.includes(required),
      `missing bootstrap PATH entry: ${required}`,
    );
  }
});

test("v0.1.84: ensureAcpSessionForMessage resolves cwd from cachedSummary when bodyCwd is missing", async () => {
  const hostId = "host-summary-cwd-v0184";
  const cid = "abcdef01-2222-3333-4444-555566667777";
  rememberSummary(hostId, `agy:${cid}`, {
    id: `agy:${cid}`,
    title: "Test AGY",
    cwd: "/homes/demo/repo",
    nativeProjectId: null,
    projectId: null,
    source: "agy-remote-ssh",
    updatedAt: Date.now(),
    createdAt: Date.now(),
    status: "idle",
    model: null,
    reasoningEffort: null,
    preview: null,
    liveOwner: null,
    ownership: "linked-readonly",
    rolloutPath: null,
  });

  const fakeHost = {
    id: hostId,
    config: {
      kind: "local",
      name: "local-test",
    },
  } as unknown as HostRow;

  // Use a failing launchOverride to verify acpHydrate resolved cwd from cachedSummary
  // (if cwd had been null, ensureAcpSessionForMessage would return null without invoking launch).
  await assert.rejects(
    () =>
      ensureAcpSessionForMessage({
        userId: "u1",
        host: fakeHost,
        cid,
        bodyCwd: null,
        launchOverride: { command: "nonexistent-acp-bin-v0184", args: [] },
      }),
    /AGY ACP failed|ENOENT|spawn|verify/i,
  );
});
