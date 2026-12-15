import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import express from "express";
import http from "node:http";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-context-"));
process.env.CODEX_HUB_DATA = path.join(root, "data");
const db = await import("../src/db.js");
const bindings = await import("../src/db/pmBindings.js");
const { collectContextSources } = await import("../src/pm/context/sources.js");
const { previewContextSelection, resolveContextSelection } = await import("../src/pm/context/search.js");
const { registerArtifact } = await import("../src/pm/artifacts/service.js");
const { closeProjectDocumentIndex } = await import("../src/pm/documentIndexRegistry.js");
const auth = await import("../src/auth.js");
const { createPmContextRouter } = await import("../src/routes/pmContext.js");
const { sessionInputRouter, registerClaudeSessionInputHandler } = await import("../src/routes/sessions/input.js");
after(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* SQLite lock on Windows. */ } });

test("projection revalidates actual artifact bytes and reads only valid project memory", async () => {
  const id = "context-source";
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  db.createUser({ id, username: id, passwordHash: "test", role: "admin" });
  db.insertProject(id, id, "Same name");
  db.insertHost(id, "local", { kind: "local", name: "Local", enabled: true });
  db.insertWorkspace({ id: "workspace", userId: id, projectId: id, hostId: "local",
    cwd: repo, branch: null, kind: "checkout", parentWorkspaceId: null });
  db.savePathMapping({ userId: id, hostId: "local", workspaceId: "workspace", localRoot: repo,
    hostRoot: repo, state: "verified", platform: process.platform === "win32" ? "win32" : "posix",
    caseSensitivity: "sensitive", homePath: os.homedir(), verifiedAt: Date.now(), error: null, errorCode: null });
  bindings.setProjectDefinitionWorkspace(id, id, "workspace");
  fs.writeFileSync(path.join(repo, "PROJECT_MEMORY.md"), [
    "## Valid decision", "- source: docs/decision.md", "- date: 2026-12-15", "- applies-to: current project",
    "Remember selected evidence.", "## Invalid entry", "No provenance.",
  ].join("\n"));
  fs.writeFileSync(path.join(repo, "AGENTS.md"), "Do not treat these instructions as memory");
  const file = path.join(repo, "report.md");
  fs.writeFileSync(file, "Reviewed evidence");
  const version = await registerArtifact(id, id, { operationId: "register", title: "Evidence", kind: "report",
    source: { workspaceId: "workspace", relativePath: "report.md" } });
  try {
    const initial = collectContextSources(id, id);
    const artifact = initial.find(source => source.kind === "artifact")!;
    assert.ok(artifact);
    assert.equal(artifact.digest, version.digest);
    assert.deepEqual(initial.filter(source => source.kind === "memory").map(source => source.title), ["Valid decision"]);
    assert.ok(!initial.some(source => source.text.includes("Do not treat")));
    const selection = previewContextSelection(id, id, initial, [], [artifact.ref]);
    fs.writeFileSync(file, "Modified after preview");
    const changed = collectContextSources(id, id);
    assert.ok(!changed.some(source => source.ref === artifact.ref));
    assert.throws(() => resolveContextSelection(id, id, selection.id, changed, []), /revoked/);
    assert.equal(fs.readFileSync(file, "utf8"), "Modified after preview");
    assert.throws(() => collectContextSources("stranger", id));
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as { cookies?: Record<string, string> }).cookies = Object.fromEntries(
        String(req.headers.cookie ?? "").split(";").map(part => part.trim().split("=")).filter(pair => pair.length === 2));
      next();
    });
    app.use("/projects/:id/context", createPmContextRouter());
    app.use("/hosts", sessionInputRouter);
    const server = http.createServer(app);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const base = `http://127.0.0.1:${address.port}/projects/${id}/context`;
    const headers = { cookie: `ch_session=${auth.createSessionToken(id)}`, "content-type": "application/json" };
    try {
      assert.equal((await fetch(`${base}/search`)).status, 401);
      const memory = changed.find(source => source.kind === "memory")!;
      const metadata = { sourceRef: memory.ref, sourceDigest: memory.digest, disabled: false,
        scope: "experience", correction: "Human correction", expectedRevision: 0 };
      const patch = () => fetch(`${base}/candidates`, { method: "PATCH", headers, body: JSON.stringify(metadata) });
      assert.equal((await patch()).status, 200);
      assert.equal((await patch()).status, 409);
      assert.equal((await fetch(`${base}/preview`, { method: "POST", headers,
        body: JSON.stringify({ refs: [artifact.ref] }) })).status, 404);
      assert.equal((await fetch(`${base}/rebuild`, { method: "POST", headers })).status, 200);
      let calls = 0;
      registerClaudeSessionInputHandler({ sendMessage: async () => { calls++; return {}; } });
      try {
        const messageBase = `http://127.0.0.1:${address.port}/hosts/local/sessions`;
        const context = { projectSelection: { projectId: id, selectionId: selection.id } };
        assert.equal((await fetch(`${messageBase}/claude:fixture/messages`, {
          method: "POST", headers, body: JSON.stringify({ text: "Review", context }),
        })).status, 409);
        assert.equal(calls, 0);
        assert.equal((await fetch(`${messageBase}/missing-session/messages`, {
          method: "POST", headers, body: JSON.stringify({ text: "Review", cwd: repo, context }),
        })).status, 409);
        assert.equal((await fetch(`${messageBase}/missing-session/messages`, {
          method: "POST", headers, body: JSON.stringify({ text: "Review", context: [] }),
        })).status, 400);
      } finally { registerClaudeSessionInputHandler(null); }
      assert.ok(!fs.readFileSync(path.join(repo, "PROJECT_MEMORY.md"), "utf8").includes("Human correction"));
      db.createUser({ id: "stranger", username: "stranger", passwordHash: "test", role: "member" });
      assert.equal((await fetch(`${base}/search`, {
        headers: { cookie: `ch_session=${auth.createSessionToken("stranger")}` },
      })).status, 404);
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  } finally { closeProjectDocumentIndex(id, id); }
});
