import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-wave2-paseo-"));
const paseoDir = path.join(tempRoot, ".paseo");
const repoArchived = path.join(tempRoot, "repo-archived");
const repoActive = path.join(tempRoot, "repo-active");
for (const dir of [
  path.join(paseoDir, "projects"),
  path.join(paseoDir, "agents"),
  repoArchived,
  repoActive,
]) {
  fs.mkdirSync(dir, { recursive: true });
}
process.env.CODEX_HUB_DATA = path.join(tempRoot, "data");
process.env.CODEX_HUB_SECRET = "wave-2-paseo-test-secret";

const db = await import("../src/db.js");
const auth = await import("../src/auth.js");
const { getTaskWorkspace, updateTaskWorkspace } = await import("../src/db/taskWorkspaces.js");
const { syncLocalPaseoTaskWorkspaces, taskWorkspaceIdForPaseo } = await import(
  "../src/sessions/paseoTaskWorkspaceSync.js"
);
const { noteHostReachable, isRecentHostReachable, clearHostReachableForTest } = await import(
  "../src/workspaceAutoVerify.js"
);

const user = db.createUser({
  id: "user-w2",
  username: "tester-w2",
  passwordHash: auth.hashPassword("secret-w2"),
  role: "admin",
});
const localHost = db.insertHost(user.id, "host-w2-local", {
  name: "Local W2",
  kind: "local",
  enabled: true,
});

after(() => {
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    /* Windows SQLite handle may remain open until exit */
  }
});

test("archived Paseo workspaces do not leak into active workspaces and archival propagates on resync", () => {
  fs.writeFileSync(
    path.join(paseoDir, "projects", "workspaces.json"),
    JSON.stringify([
      {
        workspaceId: "ws-archived-flag",
        cwd: repoArchived,
        title: "Archived Flag",
        archived: true,
      },
      {
        workspaceId: "ws-becomes-archived",
        cwd: repoActive,
        title: "Initially Active",
      },
    ]),
  );

  syncLocalPaseoTaskWorkspaces(user.id, localHost, { paseoDir });

  // Archived entry must NOT auto-create an active `workspaces` row.
  const activeWorkspaces = db.listWorkspaces(user.id, localHost.id);
  assert.equal(
    activeWorkspaces.some((ws) => ws.cwd === repoArchived),
    false,
    "archived Paseo task workspace must not register an active workspace row",
  );
  assert.equal(
    getTaskWorkspace(user.id, taskWorkspaceIdForPaseo("ws-archived-flag"))?.archived,
    true,
  );

  // Rename active entry as a user customization before Paseo archives it.
  const activeId = taskWorkspaceIdForPaseo("ws-becomes-archived");
  updateTaskWorkspace(user.id, activeId, { title: "User Custom Title", tags: ["keep"] });

  fs.writeFileSync(
    path.join(paseoDir, "projects", "workspaces.json"),
    JSON.stringify([
      {
        workspaceId: "ws-archived-flag",
        cwd: repoArchived,
        title: "Archived Flag",
        archived: true,
      },
      {
        workspaceId: "ws-becomes-archived",
        cwd: repoActive,
        title: "Should Not Overwrite",
        status: "archived",
      },
    ]),
  );

  syncLocalPaseoTaskWorkspaces(user.id, localHost, { paseoDir });
  const propagated = getTaskWorkspace(user.id, activeId);
  assert.equal(propagated?.archived, true);
  assert.equal(propagated?.title, "User Custom Title");
  assert.deepEqual(propagated?.tags, ["keep"]);
});

test("isRecentHostReachable tracks bounded SSH reachability signals", () => {
  clearHostReachableForTest();
  assert.equal(isRecentHostReachable(user.id, "ssh-zgca", 1_000), false);
  noteHostReachable(user.id, "ssh-zgca", 1_000);
  assert.equal(isRecentHostReachable(user.id, "ssh-zgca", 2_000), true);
  assert.equal(isRecentHostReachable(user.id, "ssh-zgca", 1_000 + 6 * 60_000), false);
  clearHostReachableForTest();
});
