import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { terminalTurnFailureFromNotification } from "../src/turnEvents.js";

const NOW = 1_800_000_000_000;

test("only explicit failed turn/completed notifications become terminal failures", () => {
  const failure = terminalTurnFailureFromNotification(
    {
      method: "turn/completed",
      params: {
        threadId: "thread-1",
        turn: {
          id: "turn-1",
          status: "failed",
          completedAt: 1_800_000_000,
          error: {
            message: "request failed at C:\\secret\\rollout.jsonl",
            codexErrorInfo: "internalServerError",
          },
        },
      },
    },
    NOW,
  );

  assert.deepEqual(failure, {
    threadId: "thread-1",
    turnId: "turn-1",
    status: "failed",
    errorCode: "internalServerError",
    error: "request failed at <path>",
    at: NOW,
  });

  assert.equal(
    terminalTurnFailureFromNotification(
      {
        method: "turn/completed",
        params: { threadId: "thread-1", turn: { id: "turn-2", status: "completed" } },
      },
      NOW,
    ),
    null,
  );
  assert.equal(
    terminalTurnFailureFromNotification(
      {
        method: "turn/completed",
        params: { threadId: "thread-1", turn: { id: "turn-3", status: "interrupted" } },
      },
      NOW,
    ),
    null,
  );
  assert.equal(
    terminalTurnFailureFromNotification(
      { method: "turn/started", params: { threadId: "thread-1" } },
      NOW,
    ),
    null,
  );
  assert.equal(
    terminalTurnFailureFromNotification(
      { method: "turn/completed", params: { threadId: "thread-1", turn: { status: "failed" } } },
      NOW,
    ),
    null,
  );
});

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-hub-turn-events-"));
process.env.CODEX_HUB_DATA = dataDir;

test("turn failure history is deduplicated, user-scoped and bounded per Host", async (t) => {
  t.after(() => {
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      // Windows can keep the sqlite handle briefly after the test process.
    }
  });
  const { createUser, insertHost, listTurnFailures, recordTurnFailure } = await import(
    "../src/db.js"
  );
  createUser({
    id: "user-1",
    username: "turn-history-user",
    passwordHash: "hash",
    role: "member",
  });
  insertHost("user-1", "host-1", { name: "Failure Host", kind: "ws", wsUrl: "ws://x" });

  for (let index = 0; index < 205; index += 1) {
    recordTurnFailure({
      userId: "user-1",
      hostId: "host-1",
      threadId: `thread-${index}`,
      turnId: `turn-${index}`,
      errorCode: "internalServerError",
      error: "provider terminal failure",
      at: NOW + index,
    });
  }
  recordTurnFailure({
    userId: "user-1",
    hostId: "host-1",
    threadId: "thread-204",
    turnId: "turn-204",
    errorCode: "changed",
    error: "must not replace the stored event",
    at: NOW + 999,
  });

  const all = listTurnFailures("user-1", { limit: 200 });
  assert.equal(all.length, 200);
  assert.equal(all[0]?.turnId, "turn-204");
  assert.equal(all.filter((event) => event.turnId === "turn-204").length, 1);
  assert.equal(listTurnFailures("user-1", { hostId: "host-1", limit: 25 }).length, 25);
  assert.equal(listTurnFailures("user-1", { hostId: "other-host" }).length, 0);
  assert.ok(all.every((event) => event.status === "failed"));
});
