import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import http from "node:http";
import express from "express";
import test, { after } from "node:test";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-runs-"));
process.env.CODEX_HUB_DATA = path.join(tempRoot, "data");
const dbMod = await import("../src/db.js");
const pmDb = await import("../src/db/pmBindings.js");
const runs = await import("../src/db/pmRuns.js");
const history = await import("../src/pm/runHistory.js");
const coupling = await import("../src/pm/workspaceCoupling.js");
const twDb = await import("../src/db/taskWorkspaces.js");
const turns = await import("../src/db/turnActivity.js");
const { db } = await import("../src/db/core.js");

after(() => {
  try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch { /* Windows locks */ }
});

const user = dbMod.createUser({
  id: "runs-user", username: "runs_user", passwordHash: "unused", role: "admin",
});
dbMod.insertHost(user.id, "runs-local", { name: "Local", kind: "local", enabled: true });
dbMod.insertProject(user.id, "runs-project", "Run fixtures");
const projectId = "runs-project";
const request = { mode: "primary" };
function prepare(operationId: string, ref = "MD-001") {
  return history.prepareStartRun(user.id, history.workItemIdentity(user.id, projectId, ref), {
    operationId, role: "primary", workspaceId: "runs-workspace",
    hostId: "runs-local", provider: "codex",
  }, request);
}

test("Run operation identities survive retries and separate executions, projects and trackers", () => {
  const first = prepare("retry-1");
  const again = prepare("retry-1");
  assert.equal(first.created, true);
  assert.equal(again.created, false);
  assert.equal(again.run.id, first.run.id);
  assert.notEqual(prepare("retry-2").run.id, first.run.id);
  assert.throws(() => prepare("retry-1", "MD-002"), /different request/);
  assert.equal(runs.getPmRun("another-user", projectId, first.run.id), null);
  assert.equal(runs.getPmRun(user.id, "another-project", first.run.id), null);
  pmDb.upsertProjectPmConfig(user.id, projectId, { mode: "github", githubRepo: "owner/first" });
  const github = prepare("github-op", "#12");
  pmDb.upsertProjectPmConfig(user.id, projectId, { githubRepo: "owner/second" });
  assert.throws(() => prepare("github-op", "#12"), /different request/);
  assert.equal(history.listRunHistory(user.id, projectId, "#12").length, 0);
  assert.ok(history.listRunHistory(user.id, projectId).some((run) => run.id === github.run.id));
  pmDb.upsertProjectPmConfig(user.id, projectId, { mode: "markdown" });
});

test("append-only events enforce revisions, duplicate payloads, chronology and terminal immutability", () => {
  const run = prepare("events").run;
  const event = {
    sourceEventId: "started", kind: "execution" as const, state: "running" as const,
    at: run.createdAt + 10, source: "turn:events", patch: { startedAt: run.createdAt + 10 },
  };
  const appended = runs.appendPmRunEvent(user.id, projectId, run.id, event, run.revision);
  assert.equal(runs.appendPmRunEvent(user.id, projectId, run.id, event).id, appended.id);
  assert.throws(() => runs.appendPmRunEvent(user.id, projectId, run.id,
    { ...event, at: event.at + 1 }), /duplicate/);
  assert.throws(() => runs.appendPmRunEvent(user.id, projectId, run.id,
    { ...event, sourceEventId: "stale-revision" }, run.revision), /revision changed/);
  assert.throws(() => runs.appendPmRunEvent(user.id, projectId, run.id,
    { ...event, sourceEventId: "stale-time", at: event.at - 1 }), /older/);
  runs.appendPmRunEvent(user.id, projectId, run.id, {
    ...event, sourceEventId: "completed", state: "completed", at: event.at + 20,
    patch: { endedAt: event.at + 20 },
  });
  assert.throws(() => runs.appendPmRunEvent(user.id, projectId, run.id,
    { ...event, sourceEventId: "late-start", at: event.at + 30 }), /immutable/);
  assert.equal(runs.listPmRunEvents(user.id, projectId, run.id).length, 3);
});

test("legacy binding reads do not migrate or guess origins after repository changes", () => {
  const binding = pmDb.createWorkItemBinding({
    userId: user.id, projectId, workItemRef: "#12", role: "primary",
  });
  const before = db.prepare("SELECT COUNT(*) AS count FROM pm_runs").get()!.count;
  const first = history.listRunHistory(user.id, projectId).find((run) => run.legacyBindingId === binding.id)!;
  pmDb.upsertProjectPmConfig(user.id, projectId, { mode: "github", githubRepo: "owner/third" });
  const second = history.listRunHistory(user.id, projectId).find((run) => run.legacyBindingId === binding.id)!;
  assert.equal(first.id, second.id);
  assert.equal(second.originResolution, "unknown");
  assert.equal(second.canonicalRef, null);
  assert.equal(second.state, "outcome_unknown");
  assert.equal(history.listRunHistory(user.id, projectId, "#12").length, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM pm_runs").get()!.count, before);
  pmDb.upsertProjectPmConfig(user.id, projectId, { mode: "markdown" });
});

test("session association requires registered project workspace and native evidence controls completion", () => {
  dbMod.insertWorkspace({
    id: "runs-workspace", userId: user.id, projectId, hostId: "runs-local",
    cwd: tempRoot, branch: "main", kind: "checkout", parentWorkspaceId: null,
  });
  const tw = twDb.createTaskWorkspace({
    userId: user.id, hostId: "runs-local", projectCwd: tempRoot, title: "Run",
    initialSessions: [{ sessionId: "run-session", provider: "codex" }],
  });
  const run = prepare("session").run;
  const binding = pmDb.createWorkItemBinding({
    userId: user.id, projectId, workItemRef: "MD-001", role: "primary",
    taskWorkspaceId: tw.id, hostId: "runs-local", provider: "codex",
  });
  history.recordRunBinding(user.id, run, binding);
  const input = { taskWorkspaceId: tw.id, hostId: "runs-local",
    provider: "codex" as const, sessionId: "run-session" };
  assert.throws(() => history.associateRunSession(user.id, projectId, run.id,
    { ...input, hostId: "wrong-host" }), /project/);
  assert.throws(() => history.associateRunSession(user.id, projectId, run.id,
    { ...input, sessionId: "unregistered" }), /not registered/);
  history.associateRunSession(user.id, projectId, run.id, input);
  const count = runs.listPmRunEvents(user.id, projectId, run.id).length;
  history.associateRunSession(user.id, projectId, run.id, input);
  assert.equal(runs.listPmRunEvents(user.id, projectId, run.id).length, count);
  assert.throws(() => history.reconcileRun(user.id, projectId, run.id, "missing"), /evidence/);
  const at = run.createdAt + 10;
  turns.recordTurnActivity({ userId: user.id, hostId: "runs-local",
    threadId: "run-session", turnId: "run-turn", status: "running", at });
  assert.notEqual(history.reconcileRun(user.id, projectId, run.id, "run-turn").state, "completed");
  turns.markHostTurnActivityUnknown(user.id, "runs-local", at + 10);
  assert.equal(history.reconcileRun(user.id, projectId, run.id, "run-turn").state, "outcome_unknown");
  turns.recordTurnActivity({ userId: user.id, hostId: "runs-local",
    threadId: "run-session", turnId: "run-turn", status: "completed", at: at + 20 });
  assert.equal(history.reconcileRun(user.id, projectId, run.id, "run-turn").state, "completed");
  twDb.deleteTaskWorkspace(user.id, tw.id);
  assert.equal(history.getRunHistory(user.id, projectId, run.id).run.workspaceValidity, "missing");
  assert.equal(history.getRunHistory(user.id, projectId, run.id).run.state, "completed");
});

test("archive overlay is reversible and active phase totals follow visible items", () => {
  const before = history.listRunHistory(user.id, projectId).length;
  history.archiveItem(user.id, projectId, "MD-001", true, "Reviewed");
  assert.equal(history.itemArchive(user.id, projectId, "MD-001").state, "archived");
  assert.deepEqual(history.activeWorkItems(user.id, projectId, [{ ref: "MD-001" }, { ref: "MD-002" }]),
    [{ ref: "MD-002" }]);
  const phase = coupling.enrichPhasesWithBindings(user.id, projectId, [{
    phase: "M1", total: 1, done: 0, inProgress: 0, ready: 1, blocked: 0,
    items: [{ ref: "MD-001", id: "MD-001", status: "ready" } as never],
  }])[0]!;
  assert.equal(phase.total, 0);
  assert.equal(phase.ready, 0);
  history.archiveItem(user.id, projectId, "MD-001", false, null);
  assert.equal(history.activeWorkItems(user.id, projectId, [{ ref: "MD-001" }]).length, 1);
  assert.equal(history.listRunHistory(user.id, projectId).length, before);
});

test("start-work persists intent before side effects and never replays an unknown operation", async () => {
  dbMod.savePathMapping({
    userId: user.id, hostId: "runs-local", workspaceId: "runs-workspace",
    localRoot: tempRoot, hostRoot: tempRoot, state: "verified",
    platform: process.platform === "win32" ? "win32" : "posix",
    caseSensitivity: process.platform === "win32" ? "insensitive" : "sensitive",
    homePath: os.homedir(), verifiedAt: Date.now(), errorCode: null, error: null,
  });
  pmDb.setProjectDefinitionWorkspace(user.id, projectId, "runs-workspace");
  const adapter = coupling.createAdapterForContext(coupling.resolveProjectPmContext(user.id, projectId));
  const item = await adapter.createItem({ title: "Retry fixture", status: "ready", body: "Keep body" });
  const source = fs.readdirSync(path.join(tempRoot, ".sovrel", "issues"))[0]!;
  const itemPath = path.join(tempRoot, ".sovrel", "issues", source);
  const bytes = fs.readFileSync(itemPath);
  let calls = 0;
  const deps = { createWorktree: async () => {
    calls++;
    const worktreePath = path.join(tempRoot, `wt-${calls}`);
    fs.mkdirSync(worktreePath);
    return { repoRoot: tempRoot, branch: "fixture", baseBranch: "main",
      baseCommit: "deadbeef", worktreePath };
  } };
  const input = { mode: "worktree" as const, operationId: "worktree-retry", provider: "codex" as const };
  const first = await coupling.startWorkOnItem(user.id, projectId, item.ref, input, deps);
  const again = await coupling.startWorkOnItem(user.id, projectId, item.ref, input, deps);
  assert.equal(first.run.id, again.run.id);
  assert.equal(calls, 1);
  const restarted = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    await import(${JSON.stringify(new URL("../src/db.ts", import.meta.url).href)});
    const { startWorkOnItem } = await import(
      ${JSON.stringify(new URL("../src/pm/workspaceCoupling.ts", import.meta.url).href)});
    const result = await startWorkOnItem("runs-user", "runs-project", ${JSON.stringify(item.ref)},
      ${JSON.stringify(input)}, { createWorktree: async () => { throw new Error("must not replay"); } });
    process.stdout.write(result.run.id);
  `], { encoding: "utf8", env: { ...process.env } });
  assert.equal(restarted.status, 0, restarted.stderr);
  assert.equal(restarted.stdout, first.run.id);
  fs.rmSync(first.run.worktreePath!, { recursive: true });
  assert.equal(history.getRunHistory(user.id, projectId, first.run.id).run.worktreeValidity, "missing");
  const unknownDeps = { createWorktree: async () => {
    calls++;
    fs.mkdirSync(path.join(tempRoot, "orphan"));
    throw new Error("transport lost after creation");
  } };
  const unknown = { ...input, operationId: "unknown-worktree" };
  await assert.rejects(coupling.startWorkOnItem(user.id, projectId, item.ref, unknown, unknownDeps),
    /unknown/);
  await assert.rejects(coupling.startWorkOnItem(user.id, projectId, item.ref, unknown, unknownDeps),
    /reconciliation/);
  assert.equal(calls, 2);
  history.archiveItem(user.id, projectId, item.ref, true, "fixture");
  assert.deepEqual(fs.readFileSync(itemPath), bytes);
  await assert.rejects(coupling.startWorkOnItem(user.id, projectId, item.ref,
    { ...input, operationId: "archived" }, deps), /archived/);
  history.archiveItem(user.id, projectId, item.ref, false, null);
  assert.deepEqual(fs.readFileSync(itemPath), bytes);
});

test("approval revocation, disconnect and failure-only evidence remain distinct", async () => {
  const hub = await import("../src/hub.js");
  const failures = await import("../src/db/turnFailures.js");
  const run = prepare("approval").run;
  const tw = twDb.createTaskWorkspace({
    userId: user.id, hostId: "runs-local", projectCwd: tempRoot, title: "Approval",
    initialSessions: [{ sessionId: "approval-session", provider: "codex" }],
  });
  history.recordRunBinding(user.id, run, pmDb.createWorkItemBinding({
    userId: user.id, projectId, workItemRef: "MD-001", role: "primary",
    taskWorkspaceId: tw.id, hostId: "runs-local", provider: "codex",
  }));
  history.associateRunSession(user.id, projectId, run.id, {
    taskWorkspaceId: tw.id, hostId: "runs-local", provider: "codex", sessionId: "approval-session",
  });
  const connection = hub.connectionFor(user.id, dbMod.getHost(user.id, "runs-local")!);
  connection.state.status = "online";
  let pending = true;
  const original = connection.listPendingRequests;
  connection.listPendingRequests = () => pending ? [{
    id: "approval-1", hostId: "runs-local", userId: user.id,
    method: "item/commandExecution/requestApproval",
    params: { threadId: "approval-session", turnId: "approval-turn" }, at: run.createdAt + 2,
  }] : [];
  try {
    turns.recordTurnActivity({ userId: user.id, hostId: "runs-local",
      threadId: "approval-session", turnId: "approval-turn", status: "running", at: run.createdAt + 1 });
    assert.equal(history.reconcileRun(user.id, projectId, run.id, "approval-turn").state, "waiting_approval");
    pending = false;
    assert.equal(history.reconcileRun(user.id, projectId, run.id, "approval-turn").state, "running");
    pending = true;
    assert.equal(history.reconcileRun(user.id, projectId, run.id, "approval-turn").state, "waiting_approval");
    connection.state.status = "offline";
    assert.equal(history.getRunHistory(user.id, projectId, run.id).run.state, "disconnected");
    turns.markHostTurnActivityUnknown(user.id, "runs-local", run.createdAt + 3);
    connection.state.status = "online";
    assert.equal(history.getRunHistory(user.id, projectId, run.id).run.state, "outcome_unknown");
    failures.recordTurnFailure({ userId: user.id, hostId: "runs-local",
      threadId: "approval-session", turnId: "approval-turn", at: run.createdAt + 4,
      error: "native failure", errorCode: "fixture" });
    assert.equal(history.reconcileRun(user.id, projectId, run.id, "approval-turn").state, "failed");
    const failureOnly = prepare("failure-only").run;
    history.recordRunBinding(user.id, failureOnly, pmDb.createWorkItemBinding({
      userId: user.id, projectId, workItemRef: "MD-001", role: "primary",
      taskWorkspaceId: tw.id, hostId: "runs-local", provider: "codex",
    }));
    history.associateRunSession(user.id, projectId, failureOnly.id, {
      taskWorkspaceId: tw.id, hostId: "runs-local", provider: "codex", sessionId: "approval-session",
    });
    failures.recordTurnFailure({ userId: user.id, hostId: "runs-local",
      threadId: "approval-session", turnId: "only-failure", at: failureOnly.createdAt + 1,
      error: "failure without start row", errorCode: "fixture" });
    assert.equal(history.reconcileRun(user.id, projectId, failureOnly.id, "only-failure").state, "failed");
  } finally {
    connection.listPendingRequests = original;
    hub.dropConnection(user.id, "runs-local");
  }
});

test("legacy project DELETE refuses Run and binding history without mutating source or records", async () => {
  const { projectsRouter } = await import("../src/routes/projects.js");
  const auth = await import("../src/auth.js");
  const app = express();
  app.use((req, _res, next) => {
    (req as { cookies?: Record<string, string> }).cookies = {
      ch_session: String(req.headers.cookie ?? "").replace("ch_session=", ""),
    };
    next();
  });
  app.use("/api", projectsRouter);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const headers = { cookie: `ch_session=${auth.createSessionToken(user.id)}` };
  const remove = (id: string) => fetch(`http://127.0.0.1:${address.port}/api/projects/${id}`,
    { method: "DELETE", headers });
  try {
    const sourceDir = path.join(tempRoot, ".sovrel", "issues");
    const source = fs.readdirSync(sourceDir).map((file) => fs.readFileSync(path.join(sourceDir, file)));
    const before = history.listRunHistory(user.id, projectId);
    const denied = await remove(projectId);
    assert.equal(denied.status, 409);
    assert.equal((await denied.json() as { code: string }).code, "hard_delete_policy_required");
    assert.deepEqual(history.listRunHistory(user.id, projectId), before);
    assert.deepEqual(fs.readdirSync(sourceDir).map((file) => fs.readFileSync(path.join(sourceDir, file))), source);
    assert.ok(dbMod.getProject(user.id, projectId));
    dbMod.insertProject(user.id, "legacy-delete-binding", "Legacy");
    pmDb.createWorkItemBinding({
      userId: user.id, projectId: "legacy-delete-binding", workItemRef: "MD-001", role: "primary",
    });
    assert.equal((await remove("legacy-delete-binding")).status, 409);
    assert.equal(pmDb.listWorkItemBindings(user.id, { projectId: "legacy-delete-binding" }).length, 1);
    dbMod.insertProject(user.id, "empty-delete", "Empty");
    assert.equal((await remove("empty-delete")).status, 200);
    assert.equal(dbMod.getProject(user.id, "empty-delete"), null);
    assert.equal((await remove("missing-project")).status, 404);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
