import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "chat-intake-"));
process.env.CODEX_HUB_DATA = path.join(root, "data");
const db = await import("../src/db.js");
const auth = await import("../src/auth.js");
const bindings = await import("../src/db/pmBindings.js");
const { db: sqlite } = await import("../src/db/core.js");
const { MarkdownTrackerAdapter } = await import("../src/pm/markdownAdapter.js");
const { createPmChatIntakeRouter } = await import("../src/routes/pmChatIntake.js");

test("chat intake confirms once, preserves append text, deduplicates composite sources and stores receipts only", async () => {
  const user = db.createUser({ id: "chat-user", username: "chat-user", passwordHash: "test", role: "admin" });
  const stranger = db.createUser({ id: "chat-other", username: "chat-other", passwordHash: "test", role: "member" });
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo, { recursive: true });
  db.insertHost(user.id, "local", { name: "Local", kind: "local", enabled: true });
  db.insertProject(user.id, "chat-project", "Chat");
  db.insertWorkspace({ id: "chat-workspace", userId: user.id, projectId: "chat-project", hostId: "local",
    cwd: repo, branch: null, kind: "checkout", parentWorkspaceId: null });
  db.savePathMapping({ userId: user.id, hostId: "local", workspaceId: "chat-workspace", localRoot: repo,
    hostRoot: repo, state: "verified", platform: process.platform === "win32" ? "win32" : "posix",
    caseSensitivity: "sensitive", homePath: os.homedir(), verifiedAt: Date.now(), errorCode: null, error: null });
  bindings.setProjectDefinitionWorkspace(user.id, "chat-project", "chat-workspace");
  db.insertProject(user.id, "unknown-project", "Unknown");
  bindings.upsertProjectPmConfig(user.id, "unknown-project", { mode: "github", githubRepo: "owner/repo" });
  let upstreamWrites = 0;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as { cookies?: Record<string, string> }).cookies = Object.fromEntries(
      String(req.headers.cookie ?? "").split(";").map(part => part.trim().split("=")).filter(pair => pair.length === 2));
    next();
  });
  app.use("/projects/:id/intake", createPmChatIntakeRouter({ ghRunner: async args => {
    if (args[0] === "issue" && args[1] === "list") return { stdout: "[]", stderr: "", exitCode: 0 };
    upstreamWrites++;
    throw new Error("connection lost after transmission");
  } }));
  const server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}/projects`;
  const headers = { cookie: `ch_session=${auth.createSessionToken(user.id)}`, "content-type": "application/json" };
  const source = { hostId: "host-a", provider: "codex", sessionId: "missing-session", turnId: "turn", itemId: "message" };
  const payload = { operationId: "create", mode: "inbox", title: "Collected", snapshot: "  PRIVATE SNAPSHOT\n\nkeep spacing\n ", source };
  const post = (body: object, project = "chat-project") => fetch(`${base}/${project}/intake`,
    { method: "POST", headers, body: JSON.stringify(body) });
  try {
    assert.equal(fs.existsSync(path.join(repo, ".sovrel/issues")), false);
    assert.equal((await fetch(`${base}/chat-project/intake`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(payload) })).status, 401);
    assert.equal((await fetch(`${base}/chat-project/intake`, { method: "POST",
      headers: { ...headers, cookie: `ch_session=${auth.createSessionToken(stranger.id)}` }, body: JSON.stringify(payload) })).status, 404);
    const invalid = await post({ ...payload, title: "" });
    assert.equal(invalid.status, 400);
    const invalidBody = await invalid.json() as Record<string, unknown>;
    assert.equal(typeof invalidBody.error, "string");
    assert.equal(invalidBody.code, "validation_failed");
    assert.equal(invalidBody.operationId, payload.operationId);
    assert.deepEqual(invalidBody.details, {});
    assert.equal(fs.existsSync(path.join(repo, ".sovrel/issues")), false);
    const responses = await Promise.all([post(payload), post({ ...payload, operationId: "double-click" })]);
    assert.ok(responses.some(response => response.status === 200));
    const adapter = new MarkdownTrackerAdapter(repo);
    assert.equal((await adapter.listItems()).length, 1);
    const initial = (await adapter.listItems())[0]!;
    assert.equal(initial.status, "inbox");
    assert.ok(initial.body.includes(payload.snapshot));
    const repeat = await post({ ...payload, operationId: "third-click" });
    assert.equal(repeat.status, 200);
    assert.equal((await repeat.json() as { duplicate: boolean }).duplicate, true);
    assert.equal((await post({ ...payload, title: "Changed" })).status, 409);
    await post({ ...payload, operationId: "different-selection", snapshot: "Second selected fragment" });
    await post({ ...payload, operationId: "different-host", source: { ...source, hostId: "host-b" } });
    await post({ ...payload, operationId: "different-provider", source: { ...source, provider: "agy" } });
    assert.equal((await adapter.listItems()).length, 4);
    const before = fs.readFileSync(path.join(repo, initial.sourcePath!), "utf8");
    const append = await post({ ...payload, operationId: "append", mode: "append", targetRef: initial.ref, snapshot: "Extra note" });
    assert.equal(append.status, 200);
    const after = fs.readFileSync(path.join(repo, initial.sourcePath!), "utf8");
    assert.ok(after.startsWith(before));
    assert.ok(after.includes("Extra note"));
    const updated = await adapter.updateItem(initial.ref, { status: "ready", expectedDigest: (await adapter.getItem(initial.ref))!.contentDigest });
    assert.equal(updated.status, "ready");
    const recovered = await post(payload);
    assert.equal((await recovered.json() as { item: { status: string } }).item.status, "ready");
    const unknownPayload = { ...payload, operationId: "unknown" };
    assert.equal((await post(unknownPayload, "unknown-project")).status, 409);
    assert.equal((await post(unknownPayload, "unknown-project")).status, 409);
    assert.equal((await post({ ...unknownPayload, operationId: "new-nonce" }, "unknown-project")).status, 409);
    assert.equal((await post({ ...unknownPayload, snapshot: "edited" }, "unknown-project")).status, 409);
    assert.equal(upstreamWrites, 1);
    const receipts = sqlite.prepare("SELECT response_json FROM operations WHERE user_id = ?").all(user.id);
    assert.ok(!JSON.stringify(receipts).includes("PRIVATE SNAPSHOT"));
    assert.ok(!JSON.stringify(receipts).includes("body"));
    assert.ok(!JSON.stringify(receipts).includes(repo.replace(/\\/g, "\\\\")));
    assert.equal(bindings.listWorkItemBindings(user.id, { projectId: "chat-project" }).length, 0);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
