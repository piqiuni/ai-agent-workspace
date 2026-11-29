import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-hub-host-events-"));
process.env.CODEX_HUB_DATA = dataDir;

test("host event history is bounded per Host", async (t) => {
  t.after(() => {
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      // Windows can keep the sqlite handle briefly after the test process.
    }
  });
  const { createUser, insertHost, listHostEvents, recordHostEvent } = await import(
    "../src/db.js"
  );
  createUser({
    id: "user-1",
    username: "history-user",
    passwordHash: "hash",
    role: "member",
  });
  insertHost("user-1", "host-1", { name: "History Host", kind: "ws", wsUrl: "ws://x" });

  for (let index = 0; index < 205; index += 1) {
    recordHostEvent({
      userId: "user-1",
      hostId: "host-1",
      status: index % 2 === 0 ? "offline" : "online",
      previousStatus: index % 2 === 0 ? "online" : "offline",
      errorKind: index % 2 === 0 ? "unreachable" : null,
      error: index % 2 === 0 ? "host could not be reached" : null,
    });
  }

  const all = listHostEvents("user-1", { limit: 200 });
  assert.equal(all.length, 200);
  const filtered = listHostEvents("user-1", { hostId: "host-1", limit: 25 });
  assert.equal(filtered.length, 25);
  assert.equal(listHostEvents("user-1", { hostId: "other-host" }).length, 0);
  assert.ok(all.every((event) => event.hostId === "host-1"));
  assert.ok(all.some((event) => event.status === "offline"));
  assert.ok(all.some((event) => event.status === "online"));
});
