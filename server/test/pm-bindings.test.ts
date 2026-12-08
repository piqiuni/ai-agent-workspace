import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { classifyOwnerPatternOverlap, detectOwnerFileConflicts } from "../src/pm/conflicts.js";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-pm-bindings-test-"));
process.env.CODEX_HUB_DATA = path.join(tempRoot, "data");

after(() => {
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    /* ignore cleanup on Windows locks */
  }
});

test("detectOwnerFileConflicts detects exact, prefix, and glob overlaps deterministically", () => {
  assert.equal(
    classifyOwnerPatternOverlap("./server/src/pm/types.ts", "server\\src\\pm\\types.ts"),
    "exact",
  );
  assert.equal(
    classifyOwnerPatternOverlap("server/src/pm", "server/src/pm/types.ts"),
    "prefix",
  );
  assert.equal(
    classifyOwnerPatternOverlap("server/src/pm/**", "server/src/pm/conflicts.ts"),
    "glob",
  );
  assert.equal(
    classifyOwnerPatternOverlap("server/src/pm/*", "server/src/pm/sub/deep.ts"),
    null,
  );
  assert.equal(
    classifyOwnerPatternOverlap("web/src/views/plan/*", "server/src/pm/*"),
    null,
  );

  const conflicts = detectOwnerFileConflicts([
    { ref: "MD-001", title: "Core types", status: "ready", ownerFiles: ["server/src/pm/**"] },
    { ref: "MD-002", title: "Conflicts helper", status: "in_progress", ownerFiles: ["server/src/pm/conflicts.ts"] },
    { ref: "MD-003", title: "Completed task", status: "done", ownerFiles: ["server/src/pm/types.ts"] },
    { ref: "MD-004", title: "Frontend plan", status: "ready", ownerFiles: ["web/src/views/plan/*.tsx"] },
  ]);

  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0]?.leftRef, "MD-001");
  assert.equal(conflicts[0]?.rightRef, "MD-002");
  assert.equal(conflicts[0]?.reason, "glob");
});

test("project_pm_configs and work_item_bindings enforce user ownership and clean cascades", async () => {
  const dbMod = await import("../src/db.js");
  const authMod = await import("../src/auth.js");
  const twMod = await import("../src/db/taskWorkspaces.js");
  const pmDb = await import("../src/db/pmBindings.js");

  const u1 = dbMod.createUser({
    id: "u-pm-1",
    username: "alice",
    passwordHash: authMod.hashPassword("pw-123456"),
    role: "admin",
  });
  const u2 = dbMod.createUser({
    id: "u-pm-2",
    username: "bob",
    passwordHash: authMod.hashPassword("pw-123456"),
    role: "member",
  });
  dbMod.insertHost(u1.id, "local", { name: "Local", kind: "local", enabled: true });
  dbMod.insertProject(u1.id, "proj-1", "Sovrel PM");

  const def = pmDb.getOrDefaultProjectPmConfig(u1.id, "proj-1");
  assert.equal(def.mode, "markdown");
  assert.equal(def.mdRoot, ".sovrel");

  const updated = pmDb.upsertProjectPmConfig(u1.id, "proj-1", {
    mode: "github",
    githubRepo: "piqiuni/ai-agent-workspace",
    githubProjectNumber: 1,
    branchTemplate: "feat/m5-{id}",
  });
  assert.equal(updated.mode, "github");
  assert.equal(updated.githubRepo, "piqiuni/ai-agent-workspace");
  assert.equal(updated.githubProjectNumber, 1);

  assert.throws(
    () => pmDb.upsertProjectPmConfig(u2.id, "proj-1", { mode: "github" }),
    /does not belong/,
  );

  const tw = twMod.createTaskWorkspace({
    userId: u1.id,
    hostId: "local",
    projectCwd: tempRoot,
    title: "Issue #219 worktree",
    branchName: "feat/m5-pm-core-bindings",
    worktreePath: path.join(tempRoot, "wt-219"),
  });

  const binding = pmDb.createWorkItemBinding({
    userId: u1.id,
    projectId: "proj-1",
    workItemRef: "MD-001",
    role: "worktree",
    taskWorkspaceId: tw.id,
    hostId: "local",
    sessionId: "codex-123",
    provider: "codex",
    branch: "feat/m5-pm-core-bindings",
    worktreePath: tw.worktreePath,
  });

  assert.equal(pmDb.listWorkItemBindings(u1.id, { projectId: "proj-1" }).length, 1);
  assert.equal(pmDb.listWorkItemBindings(u2.id, { projectId: "proj-1" }).length, 0);

  const patched = pmDb.updateWorkItemBinding(u1.id, binding.id, { externalRef: "#219" });
  assert.equal(patched?.externalRef, "#219");

  // Deleting task_workspace sets task_workspace_id NULL instead of crashing or losing binding trace.
  twMod.deleteTaskWorkspace(u1.id, tw.id);
  const afterWsDelete = pmDb.getWorkItemBinding(u1.id, binding.id);
  assert.ok(afterWsDelete);
  assert.equal(afterWsDelete.taskWorkspaceId, null);

  // Deleting project cascades config & bindings cleanly.
  dbMod.deleteProject(u1.id, "proj-1");
  assert.equal(pmDb.getProjectPmConfig(u1.id, "proj-1"), null);
  assert.equal(pmDb.listWorkItemBindings(u1.id, { projectId: "proj-1" }).length, 0);
});
