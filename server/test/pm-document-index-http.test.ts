import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-index-http-"));
process.env.CODEX_HUB_DATA = path.join(root, "data");
const db = await import("../src/db.js");
const auth = await import("../src/auth.js");
const { setProjectDefinitionWorkspace } = await import("../src/db/pmBindings.js");
const { createPmDocumentsRouter } = await import("../src/routes/pmDocuments.js");
const { closeProjectDocumentIndex } = await import("../src/pm/documentIndexRegistry.js");

test("HTTP document index enforces ownership and compares stale drafts without writing", async () => {
  const user = db.createUser({ id: "index-user", username: "index-user", passwordHash: "test", role: "admin" });
  const stranger = db.createUser({ id: "index-stranger", username: "index-stranger", passwordHash: "test", role: "member" });
  const repo = path.join(root, "repo");
  fs.mkdirSync(path.join(repo, ".sovrel/issues"), { recursive: true });
  const file = path.join(repo, ".sovrel/issues/task.md");
  fs.writeFileSync(file, "# Original\n");
  db.insertHost(user.id, "local", { name: "Local", kind: "local", enabled: true });
  db.insertProject(user.id, "project", "Project");
  db.insertWorkspace({ id: "workspace", userId: user.id, projectId: "project", hostId: "local",
    cwd: repo, branch: null, kind: "checkout", parentWorkspaceId: null });
  db.savePathMapping({ userId: user.id, hostId: "local", workspaceId: "workspace", localRoot: repo,
    hostRoot: repo, state: "verified", platform: process.platform === "win32" ? "win32" : "posix",
    caseSensitivity: "sensitive", homePath: os.homedir(), verifiedAt: Date.now(), errorCode: null, error: null });
  setProjectDefinitionWorkspace(user.id, "project", "workspace");
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as { cookies?: Record<string, string> }).cookies = Object.fromEntries(
      String(req.headers.cookie ?? "").split(";").map((part) => part.trim().split("=")).filter((pair) => pair.length === 2),
    );
    next();
  });
  app.use("/projects/:id/documents", createPmDocumentsRouter());
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}/projects/project/documents`;
  const headers = { cookie: `ch_session=${auth.createSessionToken(user.id)}`, "content-type": "application/json" };
  try {
    assert.equal((await fetch(`${base}/index`)).status, 401);
    assert.equal((await fetch(`${base}/index`, { headers: { cookie: `ch_session=${auth.createSessionToken(stranger.id)}` } })).status, 404);
    const initial = await (await fetch(`${base}/index`, { headers })).json() as {
      index: { revision: number; documents: Array<{ digest: string }> };
    };
    const digest = initial.index.documents[0]!.digest;
    await fetch(`${base}/index?lease=old-view`, { headers });
    await fetch(`${base}/index?lease=new-view`, { headers });
    await fetch(`${base}/index?lease=old-view`, { method: "DELETE", headers });
    const retained = await (await fetch(`${base}/index`, { headers })).json() as { index: { scans: number } };
    assert.equal(retained.index.scans, 1);
    fs.writeFileSync(file, "# External\n");
    const response = await fetch(`${base}/compare`, { method: "POST", headers,
      body: JSON.stringify({ path: ".sovrel/issues/task.md", draft: "# Unsaved draft", expectedDigest: digest }) });
    assert.equal(response.status, 200);
    const comparison = await response.json() as { draft: string; current: { content: string }; externallyModified: boolean };
    assert.equal(comparison.draft, "# Unsaved draft");
    assert.equal(comparison.current.content, "# External\n");
    assert.equal(comparison.externallyModified, true);
    assert.equal(fs.readFileSync(file, "utf8"), "# External\n");
    const changed = await (await fetch(`${base}/index?refresh=true&since=${initial.index.revision}`, { headers })).json() as { index: { invalidated: boolean } };
    assert.equal(changed.index.invalidated, true);
    fs.unlinkSync(file);
    const deleted = await (await fetch(`${base}/compare`, { method: "POST", headers,
      body: JSON.stringify({ path: ".sovrel/issues/task.md", draft: "kept", expectedDigest: digest }) })).json() as { deleted: boolean; draft: string };
    assert.equal(deleted.deleted, true);
    assert.equal(deleted.draft, "kept");
    assert.equal((await fetch(`${base}/content?path=package.json`, { headers })).status, 403);
    assert.equal((await fetch(`${base}/index`, { method: "DELETE", headers })).status, 200);
  } finally {
    closeProjectDocumentIndex(user.id, "project");
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* SQLite is open on Windows. */ }
  }
});

test("exact custom task directory supports CRUD and preserves lossless source", async () => {
  const { MarkdownTrackerAdapter } = await import("../src/pm/markdownAdapter.js");
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "pm-custom-path-"));
  const adapter = new MarkdownTrackerAdapter(repo, { issuesPath: "planning/backlog" });
  try {
    const created = await adapter.createItem({ title: "Custom task", type: "task" });
    assert.ok(created.sourcePath?.startsWith("planning/backlog/"));
    assert.equal(fs.existsSync(path.join(repo, ".sovrel/issues")), false);
    const file = path.join(repo, created.sourcePath!);
    const source = fs.readFileSync(file, "utf8").replace("status: backlog", "status: backlog # keep\ncustom: |\n  untouched");
    fs.writeFileSync(file, source);
    const before = await adapter.getItem(created.ref);
    const patched = await adapter.updateItem(created.ref, { status: "ready", expectedDigest: before!.contentDigest });
    assert.equal(patched.status, "ready");
    assert.ok(fs.readFileSync(file, "utf8").includes("status: ready # keep\ncustom: |\n  untouched"));
    assert.equal((await adapter.listItems()).length, 1);
    assert.throws(() => new MarkdownTrackerAdapter(repo, { issuesPath: "../escape" }));
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});
