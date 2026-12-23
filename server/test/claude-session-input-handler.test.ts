import assert from "node:assert/strict";
import test from "node:test";

import type { HostRow } from "../src/db.js";
import {
  createLocalClaudeSessionInputHandler,
} from "../src/providers/claude/sessionInputHandler.js";
import {
  LocalClaudeResumeError,
  type SendLocalClaudeResumeOptions,
} from "../src/providers/claude/localResume.js";

const USER_ID = "claude-handler-user";
const NATIVE_ID = "11111111-1111-4111-8111-111111111111";

function host(kind: "local" | "ssh" = "local"): HostRow {
  return {
    id: "claude-handler-host",
    userId: USER_ID,
    config: {
      name: "Claude handler fixture",
      kind,
      enabled: true,
    },
    createdAt: 1,
    updatedAt: 1,
  };
}

function context(kind: "local" | "ssh" = "local") {
  return {
    userId: USER_ID,
    host: host(kind),
    target: {
      provider: "claude-code" as const,
      nativeId: NATIVE_ID,
      threadId: `claude:${NATIVE_ID}`,
    },
    sessionId: `claude:${NATIVE_ID}`,
    nativeId: NATIVE_ID,
    body: {
      text: "resume this",
      permissionMode: "plan",
      model: "claude-test",
    },
  };
}

test("local Claude input handler reuses turn-resume send and interrupt", async () => {
  let sent: SendLocalClaudeResumeOptions | null = null;
  let interrupted: string | null = null;
  const handler = createLocalClaudeSessionInputHandler({
    resumeMode: () => "turn-resume",
    sendMessage: async (options) => {
      sent = options;
      return {
        ok: true,
        mode: "resume",
        sessionId: options.sessionId ?? `claude:${NATIVE_ID}`,
        nativeId: NATIVE_ID,
        turnId: "turn-1",
        pid: null,
      };
    },
    interrupt: (sessionId) => {
      interrupted = sessionId;
      return { ok: true };
    },
  });
  const input = context();
  const result = await handler.sendMessage(input);
  assert.equal(result.turnId, "turn-1");
  assert.equal(sent?.sessionId, `claude:${NATIVE_ID}`);
  assert.equal(sent?.permissionMode, "plan");
  assert.equal(sent?.model, "claude-test");
  assert.equal(sent?.text, "resume this");
  assert.deepEqual(await handler.interrupt?.(input), { ok: true });
  assert.equal(interrupted, `claude:${NATIVE_ID}`);
});

test("local Claude input handler enforces pty-only and local-host rules", async () => {
  const ptyOnly = createLocalClaudeSessionInputHandler({
    resumeMode: () => "pty-only",
    sendMessage: async () => {
      throw new Error("must not dispatch");
    },
    interrupt: () => {
      throw new Error("must not interrupt");
    },
  });
  await assert.rejects(
    ptyOnly.sendMessage(context()),
    (error: unknown) =>
      error instanceof LocalClaudeResumeError && error.status === 409,
  );
  await assert.rejects(
    ptyOnly.interrupt?.(context()) ?? Promise.resolve(),
    (error: unknown) =>
      error instanceof LocalClaudeResumeError && error.status === 409,
  );

  const ssh = createLocalClaudeSessionInputHandler({
    resumeMode: () => "turn-resume",
    sendMessage: async () => {
      throw new Error("must not dispatch");
    },
  });
  await assert.rejects(
    ssh.sendMessage(context("ssh")),
    (error: unknown) =>
      error instanceof LocalClaudeResumeError && error.status === 409,
  );
});
