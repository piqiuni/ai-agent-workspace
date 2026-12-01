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
  const {
    countTurnActivity,
    createUser,
    insertHost,
    listTurnActivity,
    listTurnFailures,
    markHostTurnActivityUnknown,
    recoverAbandonedTurnActivity,
    recordTurnActivity,
    recordTurnFailure,
  } = await import("../src/db.js");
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

  recordTurnActivity({
    userId: "user-1",
    hostId: "host-1",
    threadId: "thread-running",
    turnId: "turn-running",
    status: "running",
    at: NOW,
  });
  recordTurnActivity({
    userId: "user-1",
    hostId: "host-1",
    threadId: "thread-running",
    turnId: "turn-running",
    status: "completed",
    at: NOW + 10,
  });
  recordTurnActivity({
    userId: "user-1",
    hostId: "host-1",
    threadId: "thread-running",
    turnId: "turn-running",
    status: "running",
    at: NOW + 20,
  });
  recordTurnActivity({
    userId: "user-1",
    hostId: "host-1",
    threadId: "thread-live",
    turnId: "turn-live",
    status: "running",
    at: NOW + 30,
  });

  const completed = listTurnActivity("user-1", {
    hostId: "host-1",
    status: "completed",
    limit: 10,
  });
  assert.equal(completed.length, 1);
  assert.equal(completed[0]?.turnId, "turn-running");
  assert.equal(completed[0]?.endedAt, NOW + 10);
  assert.equal(
    listTurnActivity("user-1", { hostId: "host-1", status: "running", limit: 10 }).length,
    1,
  );

  markHostTurnActivityUnknown("user-1", "host-1", NOW + 40);
  assert.equal(
    listTurnActivity("user-1", { hostId: "host-1", status: "running", limit: 10 }).length,
    0,
  );
  assert.equal(
    listTurnActivity("user-1", {
      hostId: "host-1",
      status: "outcome_unknown",
      limit: 10,
    }).length,
    1,
  );
  assert.equal(listTurnActivity("user-1", { hostId: "other-host" }).length, 0);

  for (let index = 0; index < 505; index += 1) {
    recordTurnActivity({
      userId: "user-1",
      hostId: "host-1",
      threadId: `thread-bulk-${index}`,
      turnId: `turn-bulk-${index}`,
      status: "running",
      at: NOW + 100 + index,
    });
  }
  assert.equal(
    countTurnActivity("user-1", { hostId: "host-1", status: "running" }),
    505,
  );
  assert.equal(
    listTurnActivity("user-1", {
      hostId: "host-1",
      status: "running",
      limit: 200,
    }).length,
    200,
  );
  assert.equal(
    listTurnActivity("user-1", {
      hostId: "host-1",
      status: "running",
      limit: 500,
    }).length,
    500,
  );

  insertHost("user-1", "host-2", {
    name: "Disconnected Host",
    kind: "ws",
    wsUrl: "ws://y",
  });
  insertHost("user-1", "host-3", {
    name: "Restarted Host",
    kind: "ws",
    wsUrl: "ws://z",
  });
  for (let index = 0; index < 3; index += 1) {
    recordTurnActivity({
      userId: "user-1",
      hostId: "host-2",
      threadId: `thread-live-${index}`,
      turnId: `turn-live-${index}`,
      status: "running",
      at: NOW + 700 + index,
    });
  }

  markHostTurnActivityUnknown("user-1", "host-1", NOW + 1_000);
  assert.equal(
    countTurnActivity("user-1", { hostId: "host-1", status: "outcome_unknown" }),
    500,
  );
  assert.equal(
    countTurnActivity("user-1", { hostId: "host-1", status: "running" }),
    0,
  );
  assert.equal(
    countTurnActivity("user-1", { hostId: "host-2", status: "running" }),
    3,
  );

  for (let index = 0; index < 2; index += 1) {
    recordTurnActivity({
      userId: "user-1",
      hostId: "host-1",
      threadId: `thread-after-unknown-${index}`,
      turnId: `turn-after-unknown-${index}`,
      status: "running",
      at: NOW + 1_100 + index,
    });
  }
  recordTurnActivity({
    userId: "user-1",
    hostId: "host-1",
    threadId: "thread-after-unknown-terminal",
    turnId: "turn-after-unknown-terminal",
    status: "completed",
    at: NOW + 1_200,
  });
  assert.equal(
    countTurnActivity("user-1", { hostId: "host-1", status: "running" }),
    2,
  );

  for (let index = 0; index < 505; index += 1) {
    recordTurnActivity({
      userId: "user-1",
      hostId: "host-3",
      threadId: `thread-restart-${index}`,
      turnId: `turn-restart-${index}`,
      status: "running",
      at: NOW + 2_000 + index,
    });
  }
  assert.equal(recoverAbandonedTurnActivity(NOW + 3_000), 510);
  assert.equal(
    countTurnActivity("user-1", { hostId: "host-3", status: "outcome_unknown" }),
    500,
  );
  assert.equal(
    countTurnActivity("user-1", { hostId: "host-3", status: "running" }),
    0,
  );
  assert.equal(
    countTurnActivity("user-1", { hostId: "host-2", status: "outcome_unknown" }),
    3,
  );
  assert.equal(
    countTurnActivity("user-1", { hostId: "host-1", status: "running" }),
    0,
  );
});
