import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import express from "express";
import { hashTree } from "./bench-pm-dataset.mjs";

test("non-code/no-Git lifecycle: preview, collect, execute, review, offline and guarded rollback", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-lifecycle-"));
  const repo = path.join(root, "source");
  fs.mkdirSync(repo);
  process.env.CODEX_HUB_DATA = path.join(root, "data");
  const db = await import("../server/src/db.ts");
  const { db: sqlite } = await import("../server/src/db/core.ts");
  const bindings = await import("../server/src/db/pmBindings.ts");
  const initialization = await import("../server/src/pm/projectDefinitionInit.ts");
  const definitions = await import("../server/src/pm/projectDefinition.ts");
  const templates = await import("../server/src/pm/projectTemplates.ts");
  const coupling = await import("../server/src/pm/workspaceCoupling.ts");
  const history = await import("../server/src/pm/runHistory.ts");
  const runs = await import("../server/src/db/pmRuns.ts");
  const { MarkdownTrackerAdapter } = await import("../server/src/pm/markdownAdapter.ts");
  const { createPmChatIntakeRouter } = await import("../server/src/routes/pmChatIntake.ts");
  const auth = await import("../server/src/auth.ts");
  const user = db.createUser({ id: "migration-user", username: "migration", passwordHash: "unused", role: "admin" });
  const projectId = "25600000-0000-4000-8000-000000001000";
  const hostId = "migration-host";
  db.insertHost(user.id, hostId, { name: "Local fixture", kind: "local", enabled: true });
  db.insertProject(user.id, projectId, "Non-code notebook");
  db.insertWorkspace({ id: "migration-workspace", userId: user.id, projectId, hostId, cwd: repo,
    branch: null, kind: "checkout", parentWorkspaceId: null });
  db.savePathMapping({ userId: user.id, hostId, workspaceId: "migration-workspace", localRoot: repo,
    hostRoot: repo, state: "verified", platform: process.platform === "win32" ? "win32" : "posix",
    caseSensitivity: "sensitive", homePath: root, verifiedAt: Date.now(), errorCode: null, error: null });
  bindings.setProjectDefinitionWorkspace(user.id, projectId, "migration-workspace");
  fs.writeFileSync(path.join(repo, "notes.txt"), "Existing user notes\r\n");
  const before = hashTree(repo);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.cookies = { ch_session: String(req.headers.cookie ?? "").replace("ch_session=", "") };
    next();
  });
  app.use("/projects/:id/intake", createPmChatIntakeRouter());
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const headers = { cookie: `ch_session=${auth.createSessionToken(user.id)}`, "content-type": "application/json" };
  const post = body => fetch(`http://127.0.0.1:${server.address().port}/projects/${projectId}/intake`,
    { method: "POST", headers, body: JSON.stringify(body) });
  try {
    const preview = initialization.previewProjectInitialization(user.id, projectId, { scope: "Notes" }, "initialize");
    assert.deepEqual(hashTree(repo), before, "preview cannot migrate old user files");
    assert.throws(() => initialization.confirmProjectInitialization(user.id, projectId,
      { scope: "Notes" }, "stale", "initialize"), { code: "revision_conflict" });
    initialization.confirmProjectInitialization(user.id, projectId, { scope: "Notes" }, preview.previewDigest, "initialize");
    const templatePreview = templates.previewProjectTemplates(user.id, projectId, { templates: ["roadmap"] });
    templates.confirmProjectTemplates(user.id, projectId, { templates: ["roadmap"] }, templatePreview.previewDigest);
    assert.equal(fs.existsSync(path.join(repo, ".git")), false);
    const payload = { operationId: "collect", mode: "inbox", title: "Review notebook",
      snapshot: "  Selected prose\n\nwith original spacing.  ",
      source: { hostId: "offline-source", provider: "codex", sessionId: "missing", turnId: "turn", itemId: "item" } };
    const collected = await post(payload);
    assert.equal(collected.status, 200);
    const { item } = await collected.json();
    assert.equal(item.status, "inbox");
    assert.ok(item.body.includes(payload.snapshot));
    const adapter = new MarkdownTrackerAdapter(repo);
    const captured = hashTree(repo);
    const duplicate = await post({ ...payload, operationId: "collect-again" });
    assert.equal((await duplicate.json()).duplicate, true);
    assert.deepEqual(hashTree(repo), captured);
    await adapter.updateItem(item.ref, { status: "ready", expectedDigest: item.contentDigest });
    const file = path.join(repo, item.sourcePath);
    const readyBytes = fs.readFileSync(file);
    const input = { mode: "primary", provider: "codex", operationId: "execute" };
    const execution = await coupling.startWorkOnItem(user.id, projectId, item.ref, input);
    assert.equal(execution.run.state, "queued");
    assert.equal((await adapter.getItem(item.ref)).status, "ready");
    // A fixture execution receipt exercises state separation without launching a Provider.
    runs.appendPmRunEvent(user.id, projectId, execution.run.id, {
      sourceEventId: "fixture-completed", kind: "execution", state: "completed",
      at: execution.run.createdAt + 100, source: "fixture:native-turn",
      patch: { endedAt: execution.run.createdAt + 100 },
    });
    assert.equal(history.getRunHistory(user.id, projectId, execution.run.id).run.state, "completed");
    assert.deepEqual(fs.readFileSync(file), readyBytes, "Run completion is neither task completion nor acceptance");
    assert.equal((await adapter.getItem(item.ref)).dod.some(check => check.checked), false);
    let sideEffects = 0;
    const unknownInput = { mode: "worktree", provider: "codex", operationId: "unknown" };
    const deps = { createWorktree: async () => {
      sideEffects++;
      fs.mkdirSync(path.join(root, "orphan-once"));
      throw new Error("Fixture transport failed after write");
    } };
    await assert.rejects(coupling.startWorkOnItem(user.id, projectId, item.ref, unknownInput, deps),
      { code: "operation_outcome_unknown" });
    await assert.rejects(coupling.startWorkOnItem(user.id, projectId, item.ref, unknownInput, deps),
      { code: "operation_outcome_unknown" });
    assert.equal(sideEffects, 1);
    const restarted = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      const { startWorkOnItem } = await import(${JSON.stringify(new URL("../server/src/pm/workspaceCoupling.ts", import.meta.url).href)});
      try {
        await startWorkOnItem(${JSON.stringify(user.id)}, ${JSON.stringify(projectId)},
          ${JSON.stringify(item.ref)}, ${JSON.stringify(unknownInput)},
          { createWorktree: async () => { throw new Error("MUST_NOT_REPLAY"); } });
        process.exitCode = 1;
      } catch (error) {
        if (error.code !== "operation_outcome_unknown") throw error;
      }
    `], { encoding: "utf8", env: { ...process.env } });
    assert.equal(restarted.status, 0, restarted.stderr);
    history.archiveItem(user.id, projectId, item.ref, true, "Reviewed fixture");
    definitions.archiveProjectDefinition(user.id, projectId, "Fixture archive", "archive");
    definitions.restoreProjectDefinition(user.id, projectId, "restore");
    history.archiveItem(user.id, projectId, item.ref, false, null);
    assert.deepEqual(fs.readFileSync(file), readyBytes);
    db.updateHost(user.id, hostId, { ...db.getHost(user.id, hostId).config, enabled: false });
    assert.throws(() => initialization.previewProjectInitialization(user.id, projectId, {}, "offline"),
      { code: "host_offline" });
    assert.equal(history.getRunHistory(user.id, projectId, execution.run.id).run.state, "completed");
    assert.deepEqual(fs.readFileSync(file), readyBytes);
    // Roll back only operation-created files whose exact digest still matches the receipt.
    const after = hashTree(repo);
    for (const [relative, digest] of Object.entries(after)) {
      if (relative in before) continue;
      assert.equal(hashTree(repo)[relative], digest);
      fs.unlinkSync(path.join(repo, relative));
    }
    assert.deepEqual(hashTree(repo), before, "preexisting notes survive explicit fixture rollback");
    assert.equal(sideEffects, 1);
  } finally {
    await new Promise(resolve => server.close(resolve));
    sqlite.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
