import assert from "node:assert/strict";
import test from "node:test";

import type { HostRow } from "../src/db.js";
import {
  CodexCommandRunnerUnavailableError,
  codexRuntimePermissionFromPolicy,
  codexSandboxPolicyForPermission,
  preflightCodexCommandRunner,
  type CodexAppServerRequester,
} from "../src/providers/codex/commandRunnerCapability.js";
import { inputFailure } from "../src/mobile/composer/sessionInputErrors.js";

const MARKER = "SOVREL_COMMAND_RUNNER_OK";

function host(platform: "win32" | "posix"): HostRow {
  return {
    id: "host-preflight",
    userId: "user-preflight",
    createdAt: 1,
    updatedAt: 1,
    config: {
      name: "preflight host",
      kind: "ssh",
      platform,
    },
  };
}

function requester(
  result: unknown,
  calls: Array<{
    method: string;
    params: unknown;
    timeoutMs: number | undefined;
  }>,
): CodexAppServerRequester {
  return {
    async request<T>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
      calls.push({ method, params, timeoutMs });
      return result as T;
    },
  };
}

test("command-runner preflight exercises the selected sandbox without a model turn", async () => {
  const calls: Array<{ method: string; params: unknown; timeoutMs: number | undefined }> = [];
  await preflightCodexCommandRunner({
    request: requester({ exitCode: 0, stdout: `${MARKER}\n`, stderr: "" }, calls),
    host: host("posix"),
    permission: "workspace",
    cwd: "/workspace/demo",
    timeoutMs: 1234,
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.method, "command/exec");
  assert.equal(calls[0]!.timeoutMs, 1234);
  assert.deepEqual(calls[0]!.params, {
    command: ["/bin/sh", "-c", `printf '%s' '${MARKER}'`],
    cwd: "/workspace/demo",
    sandboxPolicy: { type: "workspaceWrite", networkAccess: false },
  });
});

test("default permission probes the configured sandbox and full access bypasses it", async () => {
  const defaultCalls: Array<{ method: string; params: unknown; timeoutMs: number | undefined }> = [];
  await preflightCodexCommandRunner({
    request: requester({ exitCode: 0, stdout: MARKER, stderr: "" }, defaultCalls),
    host: host("win32"),
    permission: "default",
  });
  assert.equal(defaultCalls.length, 1);
  assert.equal(defaultCalls[0]!.method, "command/exec");
  assert.equal(
    Object.prototype.hasOwnProperty.call(
      defaultCalls[0]!.params as Record<string, unknown>,
      "sandboxPolicy",
    ),
    false,
  );

  const fullCalls: Array<{ method: string; params: unknown; timeoutMs: number | undefined }> = [];
  await preflightCodexCommandRunner({
    request: requester({}, fullCalls),
    host: host("win32"),
    permission: "full",
  });
  assert.equal(fullCalls.length, 0);
});

test("runner pipe failures are actionable, bounded, and do not expose raw transport text", async () => {
  const request: CodexAppServerRequester = {
    async request<T>(): Promise<T> {
      throw new Error(
        "timed out connecting runner pipe-in at C:\\Users\\private\\profile\\secret-token",
      );
    },
  };
  await assert.rejects(
    preflightCodexCommandRunner({
      request,
      host: host("win32"),
      permission: "workspace",
      timeoutMs: 50,
    }),
    (error: unknown) => {
      assert.ok(error instanceof CodexCommandRunnerUnavailableError);
      assert.equal(error.status, 409);
      assert.equal(error.code, "command_runner_unavailable");
      assert.equal(error.permissionMode, "workspace");
      assert.equal(error.reasonCode, "runner_pipe_unavailable");
      assert.equal(error.retryable, true);
      assert.match(error.message, /No prompt was sent/);
      assert.match(error.message, /permission mode was not changed/);
      assert.doesNotMatch(error.message, /private|secret-token/);
      return true;
    },
  );
});

test("runner timeout retries one read-only probe without sending a prompt", async () => {
  let calls = 0;
  await preflightCodexCommandRunner({
    request: {
      async request<T>(method: string): Promise<T> {
        assert.equal(method, "command/exec");
        calls += 1;
        if (calls === 1) throw new Error("runner request timed out after 20000ms");
        return { exitCode: 0, stdout: MARKER, stderr: "" } as T;
      },
    },
    host: host("posix"),
    permission: "workspace",
    retryDelayMs: 0,
  });
  assert.equal(calls, 2);

  calls = 0;
  await assert.rejects(
    preflightCodexCommandRunner({
      request: {
        async request<T>(): Promise<T> {
          calls += 1;
          throw new Error("runner request timed out after 20000ms");
        },
      },
      host: host("posix"),
      permission: "workspace",
      retryDelayMs: 0,
    }),
    (error: unknown) => (
      error instanceof CodexCommandRunnerUnavailableError
      && error.reasonCode === "runner_timeout"
      && error.retryable === true
    ),
  );
  assert.equal(calls, 2);
});

test("nonzero, malformed, and missing-output probes fail closed", async () => {
  const calls: Array<{ method: string; params: unknown; timeoutMs: number | undefined }> = [];
  await assert.rejects(
    preflightCodexCommandRunner({
      request: requester(
        { exitCode: 1, stdout: "", stderr: "sandbox setup failed at /private/host" },
        calls,
      ),
      host: host("posix"),
      permission: "readonly",
    }),
    (error: unknown) => (
      error instanceof CodexCommandRunnerUnavailableError
      && error.reasonCode === "sandbox_setup_failed"
      && !error.message.includes("/private/host")
    ),
  );

  await assert.rejects(
    preflightCodexCommandRunner({
      request: requester({ exitCode: 0, stdout: "", stderr: "" }, calls),
      host: host("posix"),
      permission: "readonly",
    }),
    (error: unknown) => (
      error instanceof CodexCommandRunnerUnavailableError
      && error.reasonCode === "runner_output_missing"
    ),
  );
});

test("permission policy mapping never turns a constrained mode into full access", () => {
  assert.deepEqual(codexSandboxPolicyForPermission("readonly"), { type: "readOnly" });
  assert.deepEqual(codexSandboxPolicyForPermission("workspace"), {
    type: "workspaceWrite",
    networkAccess: false,
  });
  assert.equal(codexSandboxPolicyForPermission("full"), undefined);
  assert.equal(codexRuntimePermissionFromPolicy("read-only"), "readonly");
  assert.equal(codexRuntimePermissionFromPolicy("workspace-write"), "workspace");
  assert.equal(codexRuntimePermissionFromPolicy("danger-full-access"), "full");
  assert.equal(codexRuntimePermissionFromPolicy(undefined, { type: "workspaceWrite" }), "workspace");
});

test("session input preserves the stable runner-unavailable error contract", () => {
  const result = inputFailure(
    new CodexCommandRunnerUnavailableError(
      "workspace",
      "runner_pipe_unavailable",
      42,
    ),
  );
  assert.equal(result.ok, false);
  if (result.ok) assert.fail("expected a failure");
  assert.equal(result.status, 409);
  assert.equal(result.code, "command_runner_unavailable");
  assert.equal(result.protocolCode, "provider_unsupported");
  assert.equal(result.responseBody?.reasonCode, "runner_pipe_unavailable");
  assert.equal(result.responseBody?.permissionMode, "workspace");
});
