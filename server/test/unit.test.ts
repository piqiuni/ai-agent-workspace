import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import path from "node:path";

const repo = path.resolve(import.meta.dirname, "..", "..");

function compileOnce() {
  execFileSync(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "server/tsconfig.json"], {
    cwd: repo,
    stdio: "ignore",
  });
}

test("compiled server modules load", () => {
  compileOnce();
  assert.ok(true);
});

test("password hashing round-trips and rejects wrong passwords", async () => {
  const { hashPassword, verifyPassword } = await import("../dist/auth.js");
  const stored = hashPassword("correct horse battery staple");
  assert.equal(verifyPassword("correct horse battery staple", stored), true);
  assert.equal(verifyPassword("wrong password", stored), false);
  assert.equal(verifyPassword("correct horse battery staple", "not-a-hash"), false);
});

test("session token is signed and expires", async () => {
  const { createSessionToken, readSessionToken } = await import("../dist/auth.js");
  const token = createSessionToken("user-1");
  const payload = readSessionToken(token);
  assert.equal(payload?.uid, "user-1");
  assert.ok((payload?.exp ?? 0) > Date.now());
  assert.equal(readSessionToken(`${token}tampered`), null);
  assert.equal(readSessionToken(undefined), null);
});

test("media detection covers the formats the console renders", async () => {
  const { mediaKindOf } = await import("../dist/sessions.js");
  assert.equal(mediaKindOf("C:/tmp/a.png"), "image");
  assert.equal(mediaKindOf("/tmp/demo.mp4"), "video");
  assert.equal(mediaKindOf("/tmp/voice.mp3"), "audio");
  assert.equal(mediaKindOf("/tmp/notes.txt"), null);
});

test("rollout scan finds the active turn and its items", async () => {
  const { scanRollout } = await import("../dist/rollout.js");
  const lines = [
    {
      timestamp: "2026-11-25T00:00:00.000Z",
      type: "event_msg",
      payload: { type: "task_started", turn_id: "turn-1" },
    },
    {
      timestamp: "2026-11-25T00:00:01.000Z",
      type: "event_msg",
      payload: {
        type: "item_completed",
        turn_id: "turn-1",
        item: { type: "AgentMessage", id: "item-1", content: [{ type: "Text", text: "hello" }] },
      },
    },
  ].map((entry) => JSON.stringify(entry));
  const snapshot = scanRollout(lines.join("\n"), "host-1", "/repo");
  assert.equal(snapshot.running, true);
  assert.equal(snapshot.turnId, "turn-1");
  const turn = snapshot.turns.find((entry) => entry.id === "turn-1");
  assert.equal(turn?.items[0]?.text, "hello");
  assert.equal(turn?.items[0]?.type, "agentMessage");
});
