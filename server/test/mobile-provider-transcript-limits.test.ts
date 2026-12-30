import assert from "node:assert/strict";
import test from "node:test";

import { readClaudeTranscript } from "../src/claude.js";
import { runRemoteAsync } from "../src/rpc/host-remote-exec.js";
import type { HostConfig } from "../src/db.js";
import { readRemoteAgySessionTranscript } from "../src/sessions/remoteAgySessions.js";

const TWO_MIB = 2 * 1024 * 1024;

test("runRemoteAsync preserves 600 KiB and 2 MiB transcripts and flags overflow", async () => {
  const config: HostConfig = { name: "Local transcript limit fixture", kind: "local" };
  for (const bytes of [600 * 1024, TWO_MIB]) {
    const result = await runRemoteAsync(
      config,
      [process.execPath, "-e", `process.stdout.write("x".repeat(${bytes}))`],
      10_000,
      10,
      undefined,
      { stdoutLimitBytes: TWO_MIB, failOnStdoutOverflow: true },
    );
    assert.equal(result.ok, true, String(bytes));
    assert.equal(result.stdout.length, bytes);
    assert.equal(result.stdoutOverflow, undefined);
  }
  const overflow = await runRemoteAsync(
    config,
    [process.execPath, "-e", `process.stdout.write("x".repeat(${TWO_MIB + 1}))`],
    10_000,
    10,
    undefined,
    { stdoutLimitBytes: TWO_MIB, failOnStdoutOverflow: true },
  );
  assert.equal(overflow.ok, false);
  assert.equal(overflow.stdoutOverflow, true);
});

test("remote Claude transcript requests a 2 MiB budget, accepts 600 KiB, and rejects overflow", async () => {
  const config: HostConfig = {
    name: "Claude limit fixture",
    kind: "ssh",
    sshTarget: "fixture.invalid",
  };
  const transcriptText = JSON.stringify({
    timestamp: "2026-12-23T00:00:00.000Z",
    uuid: "message-1",
    type: "user",
    message: { role: "user", content: `hello ${"x".repeat(600 * 1024)}` },
  });
  let capturedLimits: { stdoutLimitBytes?: number; failOnStdoutOverflow?: boolean } | undefined;
  const success = await readClaudeTranscript(config, "claude-native-1", {
    turns: 10,
    runRemoteAsync: (async (
      _config: HostConfig,
      command: string[],
      _timeoutMs?: number,
      _connectTimeoutSeconds?: number,
      _signal?: AbortSignal,
      limits?: { stdoutLimitBytes?: number; failOnStdoutOverflow?: boolean },
    ) => {
      if (command[0] === "python3") {
        return {
          ok: true,
          stdout: JSON.stringify({
            found: { path: "/tmp/claude.jsonl", updatedAt: 1, size: transcriptText.length },
          }),
          stderr: "",
          code: 0,
          timedOut: false,
        };
      }
      capturedLimits = limits;
      return {
        ok: true,
        stdout: transcriptText,
        stderr: "",
        code: 0,
        timedOut: false,
      };
    }) as never,
  });
  assert.equal(capturedLimits?.stdoutLimitBytes, TWO_MIB);
  assert.equal(capturedLimits?.failOnStdoutOverflow, true);
  assert.ok(success.turns.length > 0);

  await assert.rejects(
    readClaudeTranscript(config, "claude-native-1", {
      turns: 10,
      runRemoteAsync: (async (
        _config: HostConfig,
        command: string[],
      ) => command[0] === "python3"
        ? {
            ok: true,
            stdout: JSON.stringify({
              found: { path: "/tmp/claude.jsonl", updatedAt: 1, size: TWO_MIB },
            }),
            stderr: "",
            code: 0,
            timedOut: false,
          }
        : {
            ok: false,
            stdout: "",
            stderr: "",
            code: null,
            timedOut: false,
            stdoutOverflow: true,
          }) as never,
    }),
  );
});

test("remote AGY transcript requests a 6 MiB budget and rejects stdout overflow", async () => {
  const config: HostConfig = {
    name: "AGY limit fixture",
    kind: "ssh",
    sshTarget: "fixture.invalid",
  };
  let capturedLimits: { stdoutLimitBytes?: number; failOnStdoutOverflow?: boolean } | undefined;
  await assert.rejects(
    readRemoteAgySessionTranscript(config, "agy-native-1", {
      turns: 10,
      runRemoteAsync: (async (
        _config: HostConfig,
        _command: string[],
        _timeoutMs?: number,
        _connectTimeoutSeconds?: number,
        _signal?: AbortSignal,
        limits?: { stdoutLimitBytes?: number; failOnStdoutOverflow?: boolean },
      ) => {
        capturedLimits = limits;
        return {
          ok: false,
          stdout: "",
          stderr: "",
          code: null,
          timedOut: false,
          stdoutOverflow: true,
        };
      }) as never,
    }),
    /6 MiB|output limit/i,
  );
  assert.equal(capturedLimits?.stdoutLimitBytes, 6 * 1024 * 1024);
  assert.equal(capturedLimits?.failOnStdoutOverflow, true);
});
