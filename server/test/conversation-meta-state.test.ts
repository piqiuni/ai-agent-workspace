import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express, { type Request } from "express";
import { listenOnEphemeralPort } from "./ephemeral-port.js";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-hub-meta-state-"));
process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "conversation-meta-state-test-secret";

const db = await import("../src/db.js");
const auth = await import("../src/auth.js");
const { conversationIdentityKey } = await import("../src/contracts.js");
const {
  parseConversationStatePatch,
  resolveConversationMetadata,
} = await import("../src/routes/conversationStateHelpers.js");
const { conversationsRouter } = await import("../src/routes/conversations.js");

const userId = "meta-user-1";
db.createUser({
  id: userId,
  username: "meta-tester",
  passwordHash: "hash",
  role: "admin",
});
const host = db.insertHost(userId, "meta-host-1", {
  name: "Meta Host",
  kind: "local",
});

const cookie = `ch_session=${auth.createSessionToken(userId)}`;
const app = express();
app.use(express.json());
app.use((req: Request, _res, next) => {
  const header = req.headers.cookie;
  const cookies: Record<string, string> = {};
  if (header) {
    for (const part of header.split(";")) {
      const separator = part.indexOf("=");
      if (separator < 0) continue;
      cookies[part.slice(0, separator).trim()] = part.slice(separator + 1).trim();
    }
  }
  (req as Request & { cookies: Record<string, string> }).cookies = cookies;
  next();
});
app.use("/api/sessions", conversationsRouter);
const { server, port } = await listenOnEphemeralPort(() => createServer(app));

test.after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  try {
    db.db.close();
  } catch {
    /* already closed */
  }
  try {
    fs.rmSync(dataDir, { recursive: true, force: true });
  } catch {
    /* Windows temp dir cleanup best-effort */
  }
});

test("parseConversationStatePatch validates customTitle, markedUnread, tags, archived, and readThroughAt", () => {
  assert.equal(parseConversationStatePatch({}).ok, false);
  assert.equal(parseConversationStatePatch({ customTitle: "a".repeat(161) }).ok, false);
  assert.equal(parseConversationStatePatch({ customTitle: "bad\u0007title" }).ok, false);
  assert.equal(parseConversationStatePatch({ markedUnread: "yes" }).ok, false);
  assert.equal(parseConversationStatePatch({ tags: "Bug" }).ok, false);
  assert.equal(parseConversationStatePatch({ tags: ["x".repeat(33)] }).ok, false);
  assert.equal(
    parseConversationStatePatch({
      tags: Array.from({ length: 21 }, (_, i) => `t${i}`),
    }).ok,
    false,
  );

  const ok = parseConversationStatePatch({
    customTitle: "  Release Checklist  ",
    markedUnread: true,
    tags: ["Bug", "bug", " 重要 ", "", "待跟进"],
    archived: false,
  });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.patch.customTitle, "Release Checklist");
    assert.equal(ok.patch.markedUnread, true);
    assert.deepEqual(ok.patch.tags, ["Bug", "重要", "待跟进"]);
    assert.equal(ok.patch.archived, false);
  }

  const clearTitle = parseConversationStatePatch({ customTitle: "   " });
  assert.equal(clearTitle.ok, true);
  if (clearTitle.ok) {
    assert.equal(clearTitle.patch.customTitle, null);
  }
});

test("conversation_state persists customTitle, markedUnread, tags, and archived across reads", () => {
  const nativeId = "thread-persist-001";
  const convId = conversationIdentityKey({
    providerId: "codex",
    hostId: host.id,
    nativeId,
  });

  const saved = db.saveConversationState({
    userId,
    conversationId: convId,
    provider: "codex",
    hostId: host.id,
    nativeId,
    customTitle: "Fix payment retry",
    markedUnread: true,
    tags: ["Bug", "重要", "bug"],
    archived: false,
  });

  assert.equal(saved.customTitle, "Fix payment retry");
  assert.equal(saved.markedUnread, true);
  assert.deepEqual(saved.tags, ["Bug", "重要"]);
  assert.equal(saved.archived, false);

  const reloaded = db.getConversationState(userId, convId);
  assert.ok(reloaded);
  assert.equal(reloaded.customTitle, "Fix payment retry");
  assert.equal(reloaded.markedUnread, true);
  assert.deepEqual(reloaded.tags, ["Bug", "重要"]);

  // Metadata resolver applies custom title override and forces unread when markedUnread=true
  const metaUnread = resolveConversationMetadata("Original title", 1000, {
    ...reloaded,
    lastReadAt: 5000,
  });
  assert.equal(metaUnread.title, "Fix payment retry");
  assert.equal(metaUnread.unread, true);

  // Reading the session advances lastReadAt and automatically clears markedUnread
  const afterRead = db.saveConversationState({
    userId,
    conversationId: convId,
    provider: "codex",
    hostId: host.id,
    nativeId,
    lastReadAt: 6000,
  });
  assert.equal(afterRead.markedUnread, false);
  assert.equal(afterRead.customTitle, "Fix payment retry");
  assert.deepEqual(afterRead.tags, ["Bug", "重要"]);
});

test("PATCH /api/sessions/state persists and returns customTitle, markedUnread, tags, and archived", async () => {
  const nativeId = "agy-uuid-1234";
  const identityKey = conversationIdentityKey({
    providerId: "agy",
    hostId: host.id,
    nativeId,
  });

  const patch = async (body: Record<string, unknown>) =>
    fetch(`http://127.0.0.1:${port}/api/sessions/state`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        cookie,
      },
      body: JSON.stringify(body),
    });

  const res1 = await patch({
    provider: "agy",
    hostId: host.id,
    nativeId,
    identityKey,
    customTitle: "Swarm Wave 13",
    markedUnread: true,
    tags: ["重要", "待跟进"],
  });
  assert.equal(res1.status, 200);
  const payload1 = (await res1.json()) as {
    archived: boolean;
    customTitle: string | null;
    markedUnread: boolean;
    tags: string[];
    identityKey: string;
  };
  assert.equal(payload1.identityKey, identityKey);
  assert.equal(payload1.customTitle, "Swarm Wave 13");
  assert.equal(payload1.markedUnread, true);
  assert.deepEqual(payload1.tags, ["重要", "待跟进"]);
  assert.equal(payload1.archived, false);

  // Partial patch preserves previous customTitle and tags while updating archived + markedUnread
  const res2 = await patch({
    provider: "agy",
    hostId: host.id,
    nativeId,
    archived: true,
    markedUnread: false,
  });
  assert.equal(res2.status, 200);
  const payload2 = (await res2.json()) as typeof payload1;
  assert.equal(payload2.archived, true);
  assert.equal(payload2.markedUnread, false);
  assert.equal(payload2.customTitle, "Swarm Wave 13");
  assert.deepEqual(payload2.tags, ["重要", "待跟进"]);

  // Invalid tags array rejected with 400
  const bad = await patch({
    provider: "agy",
    hostId: host.id,
    nativeId,
    tags: [123],
  });
  assert.equal(bad.status, 400);
});
