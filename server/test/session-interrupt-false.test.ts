import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type { HostRow } from "../src/db.js";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "session-interrupt-false-"));
process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "session-interrupt-false-secret";

const {
  executeSessionInterruptInput,
  registerClaudeSessionInputHandler,
} = await import("../src/mobile/composer/sessionInputApplication.js");
const { db } = await import("../src/db.js");
const {
  createLocalClaudeSessionInputHandler,
} = await import("../src/providers/claude/sessionInputHandler.js");
const { interruptLocalClaudeResume } = await import(
  "../src/providers/claude/localResume.js"
);

test.after(() => {
  registerClaudeSessionInputHandler(createLocalClaudeSessionInputHandler());
  try {
    db.close();
  } catch {
    // already closed
  }
  try {
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // Windows may keep the sqlite handle briefly after close
  }
});

const USER_ID = "interrupt-false-user";
const UUID = "22222222-2222-4222-8222-222222222222";

function host(kind: "local" | "agent"): HostRow {
  return {
    id: `interrupt-false-${kind}`,
    userId: USER_ID,
    config:
      kind === "agent"
        ? { name: "Agent fixture", kind, providers: ["agy"], enabled: true }
        : { name: "Local fixture", kind, enabled: true },
    createdAt: 1,
    updatedAt: 1,
  };
}

test("local Claude resume interrupt false is a deterministic conflict", async () => {
  registerClaudeSessionInputHandler(
    createLocalClaudeSessionInputHandler({
      resumeMode: () => "turn-resume",
      interrupt: interruptLocalClaudeResume,
    }),
  );
  const result = await executeSessionInterruptInput({
    userId: USER_ID,
    host: host("local"),
    target: {
      provider: "claude-code",
      nativeId: UUID,
      threadId: `claude:${UUID}`,
    },
    body: {},
  });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.status, 409);
    assert.equal(result.code, "conflict");
    assert.equal(result.protocolCode, "conflict");
  }
});

test("local and agent AGY interrupt false is a deterministic conflict", async () => {
  const local = await executeSessionInterruptInput({
    userId: USER_ID,
    host: host("local"),
    target: { provider: "agy", nativeId: UUID, threadId: `agy:${UUID}` },
    body: {},
  });
  assert.equal(local.ok, false);
  if (!local.ok) {
    assert.equal(local.status, 409);
    assert.equal(local.code, "conflict");
    assert.equal(local.protocolCode, "conflict");
  }

  const agent = await executeSessionInterruptInput(
    {
      userId: USER_ID,
      host: host("agent"),
      target: { provider: "agy", nativeId: UUID, threadId: `agy:${UUID}` },
      body: {},
    },
    { interruptAgyConversation: async () => ({ ok: false }) },
  );
  assert.equal(agent.ok, false);
  if (!agent.ok) {
    assert.equal(agent.status, 409);
    assert.equal(agent.code, "conflict");
    assert.equal(agent.protocolCode, "conflict");
  }
});
