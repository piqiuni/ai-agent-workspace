import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-r2-track5-"));
process.env.CODEX_HUB_DATA = path.join(tempRoot, "data");

after(() => {
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    /* ignore Windows SQLite lock cleanup */
  }
});

test("syncGitHubBoard defaults to false, persists across updates, and survives workspace binding", async () => {
  const db = await import("../src/db.js");
  const pmDb = await import("../src/db/pmBindings.js");
  const repo = path.join(tempRoot, "repo-config");
  fs.mkdirSync(repo, { recursive: true });

  const userId = "u-r2-t5-cfg";
  db.createUser({ id: userId, username: "r2t5cfg", passwordHash: "pw", role: "admin" });
  db.insertHost(userId, "h-cfg", { name: "Local", kind: "local", enabled: true });
  db.insertProject(userId, "p-cfg", "Config Project");
  db.insertWorkspace({
    id: "ws-cfg",
    userId,
    projectId: "p-cfg",
    hostId: "h-cfg",
    cwd: repo,
    branch: "main",
    kind: "checkout",
    parentWorkspaceId: null,
  });

  const def = pmDb.getOrDefaultProjectPmConfig(userId, "p-cfg");
  assert.equal(def.syncGitHubBoard, false);

  const enabled = pmDb.upsertProjectPmConfig(userId, "p-cfg", {
    mode: "github",
    githubRepo: "acme/sovrel-demo",
    githubProjectNumber: 7,
    syncGitHubBoard: true,
  });
  assert.equal(enabled.syncGitHubBoard, true);

  pmDb.setProjectDefinitionWorkspace(userId, "p-cfg", "ws-cfg");
  const reloaded = pmDb.getProjectPmConfig(userId, "p-cfg");
  assert.equal(reloaded?.syncGitHubBoard, true);
  assert.equal(reloaded?.githubProjectNumber, 7);

  const disabled = pmDb.upsertProjectPmConfig(userId, "p-cfg", { syncGitHubBoard: false });
  assert.equal(disabled.syncGitHubBoard, false);
});

test("GitHubGhAdapter gates remote calls when syncGitHubBoard=false and maps Projects v2 Status when true", async () => {
  const { GitHubGhAdapter } = await import("../src/pm/githubGhAdapter.js");

  const callsOff: string[][] = [];
  const offAdapter = new GitHubGhAdapter({
    githubRepo: "acme/demo",
    githubProjectNumber: 5,
    syncGitHubBoard: false,
    runner: async (args) => {
      callsOff.push([...args]);
      return { stdout: "[]", stderr: "", exitCode: 0 };
    },
  });
  assert.deepEqual(await offAdapter.listItems(), []);
  assert.deepEqual(await offAdapter.listPhases(), []);
  assert.deepEqual(callsOff, []);

  const callsOn: string[][] = [];
  const onAdapter = new GitHubGhAdapter({
    githubRepo: "acme/demo",
    githubProjectNumber: 5,
    syncGitHubBoard: true,
    runner: async (args) => {
      callsOn.push([...args]);
      if (args[0] === "issue" && args[1] === "list") {
        return {
          stdout: JSON.stringify([
            { number: 11, title: "Alpha", body: "", state: "OPEN", labels: [] },
            { number: 12, title: "Beta", body: "", state: "OPEN", labels: [] },
          ]),
          stderr: "",
          exitCode: 0,
        };
      }
      if (args[0] === "project" && args[1] === "item-list") {
        return {
          stdout: JSON.stringify({
            items: [
              {
                status: "In Progress",
                content: { number: 11, repository: "acme/demo", url: "https://github.com/acme/demo/issues/11" },
              },
              {
                Status: "In Review",
                content: { url: "https://github.com/acme/demo/issues/12" },
              },
            ],
          }),
          stderr: "",
          exitCode: 0,
        };
      }
      return { stdout: "[]", stderr: "", exitCode: 0 };
    },
  });

  const items = await onAdapter.listItems();
  assert.equal(items.find((i) => i.id === "11")?.status, "in_progress");
  assert.equal(items.find((i) => i.id === "12")?.status, "review");
  assert.ok(callsOn.some((c) => c[0] === "project" && c[1] === "item-list"));
});

test("buildManagedPmCatalog inspects managed projects/workspaces/git remotes locally without calling gh", async () => {
  const db = await import("../src/db.js");
  const twDb = await import("../src/db/taskWorkspaces.js");
  const { buildManagedPmCatalog, parseGitHubRepoFromRemoteUrl } = await import("../src/pm/managedCatalog.js");

  assert.equal(parseGitHubRepoFromRemoteUrl("git@github.com:acme/widget.git"), "acme/widget");
  assert.equal(parseGitHubRepoFromRemoteUrl("https://github.com/acme/widget.git"), "acme/widget");
  assert.equal(parseGitHubRepoFromRemoteUrl("ssh://git@github.com/acme/widget"), "acme/widget");
  assert.equal(parseGitHubRepoFromRemoteUrl("https://gitlab.com/acme/widget.git"), null);

  const repo = path.join(tempRoot, "managed-repo");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.mkdirSync(path.join(repo, ".sovrel", "issues"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".sovrel", "project.yaml"), "schemaVersion: 2\n");
  fs.writeFileSync(
    path.join(repo, ".git", "config"),
    '[remote "origin"]\n\turl = git@github.com:acme/managed-app.git\n',
  );

  const userId = "u-r2-t5-cat";
  db.createUser({ id: userId, username: "r2t5cat", passwordHash: "pw", role: "admin" });
  db.insertHost(userId, "h-cat", { name: "Win", kind: "local", enabled: true });
  db.insertProject(userId, "p-cat", "Managed App");
  db.insertWorkspace({
    id: "ws-cat",
    userId,
    projectId: "p-cat",
    hostId: "h-cat",
    cwd: repo,
    branch: "main",
    kind: "checkout",
    parentWorkspaceId: null,
  });
  db.savePathMapping({
    userId,
    hostId: "h-cat",
    workspaceId: "ws-cat",
    localRoot: repo,
    hostRoot: repo,
    state: "verified",
    platform: process.platform === "win32" ? "win32" : "posix",
    caseSensitivity: process.platform === "win32" ? "insensitive" : "sensitive",
    homePath: os.homedir(),
    verifiedAt: Date.now(),
    errorCode: null,
    error: null,
  });
  twDb.createTaskWorkspace({
    userId,
    hostId: "h-cat",
    projectCwd: repo,
    title: "Track 5 task",
    branchName: "feat/r2-track-5",
  });

  const catalog = buildManagedPmCatalog(userId);
  assert.equal(catalog.source, "managed-only");
  assert.equal(catalog.queriedGitHubApi, false);
  assert.equal(catalog.projects.length, 1);
  assert.equal(catalog.projects[0]?.detectedGithubRepo, "acme/managed-app");
  assert.equal(catalog.projects[0]?.hasSovrelDocs, true);
  assert.equal(catalog.projects[0]?.syncGitHubBoard, false);
  assert.equal(catalog.workspaces[0]?.hasProjectYaml, true);
  assert.equal(catalog.workspaces[0]?.hasIssuesDir, true);
  assert.equal(catalog.taskWorkspaces.length, 1);
});

test("getProjectDefinitionSelection auto-binds single workspace and skips selection in github/opt-in mode", async () => {
  const db = await import("../src/db.js");
  const pmDb = await import("../src/db/pmBindings.js");
  const { getProjectDefinitionSelection } = await import("../src/pm/projectDefinition.js");

  const repo = path.join(tempRoot, "autobind-repo");
  fs.mkdirSync(repo, { recursive: true });
  const userId = "u-r2-t5-def";
  db.createUser({ id: userId, username: "r2t5def", passwordHash: "pw", role: "admin" });
  db.insertHost(userId, "h-def", { name: "Local", kind: "local", enabled: true });

  // Single available local workspace auto-binds
  db.insertProject(userId, "p-auto", "Auto");
  db.insertWorkspace({
    id: "ws-auto",
    userId,
    projectId: "p-auto",
    hostId: "h-def",
    cwd: repo,
    branch: "main",
    kind: "checkout",
    parentWorkspaceId: null,
  });
  db.savePathMapping({
    userId,
    hostId: "h-def",
    workspaceId: "ws-auto",
    localRoot: repo,
    hostRoot: repo,
    state: "verified",
    platform: process.platform === "win32" ? "win32" : "posix",
    caseSensitivity: process.platform === "win32" ? "insensitive" : "sensitive",
    homePath: os.homedir(),
    verifiedAt: Date.now(),
    errorCode: null,
    error: null,
  });
  const autoSel = getProjectDefinitionSelection(userId, "p-auto");
  assert.equal(autoSel.requiresWorkspaceSelection, false);
  assert.equal(autoSel.bindingWorkspaceId, "ws-auto");

  // GitHub mode with zero workspaces skips workspace selection
  db.insertProject(userId, "p-gh", "GH Only");
  pmDb.upsertProjectPmConfig(userId, "p-gh", { mode: "github", githubRepo: "acme/only" });
  const ghSel = getProjectDefinitionSelection(userId, "p-gh");
  assert.equal(ghSel.requiresWorkspaceSelection, false);
  assert.equal(ghSel.candidates.length, 0);
});

test("memoryIndex extracts read-only AGENTS.md and CLAUDE.md headings with sourceFile badges", async () => {
  const {
    MEMORY_INDEX_LIMITS,
    buildMemoryIndexResponse,
    planMemoryIndexWorkspaces,
    scanMemoryIndexWorkspaces,
  } = await import("../src/memoryIndex.js");

  const repo = path.join(tempRoot, "mem-repo");
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(
    path.join(repo, "AGENTS.md"),
    "# Repo Rules\n\n## Coding Style\nPrefer strict TypeScript and small modules.\n\n## Safety\nNever commit credentials.\n",
  );
  fs.writeFileSync(
    path.join(repo, "CLAUDE.md"),
    "## Testing\nRun node --import tsx --test before commits.\n",
  );

  const plans = planMemoryIndexWorkspaces(
    "u-mem",
    [{ id: "ws-mem", userId: "u-mem", projectId: "p-mem", hostId: "h-mem", cwd: repo, branch: "main" }],
    [{ id: "h-mem", userId: "u-mem", config: { name: "Local", kind: "local", enabled: true } }],
    () => ({
      state: "verified",
      hostRoot: repo,
      platform: process.platform === "win32" ? "win32" : "posix",
      caseSensitivity: process.platform === "win32" ? "insensitive" : "sensitive",
      homePath: null,
    }),
  );

  const scans = await scanMemoryIndexWorkspaces(plans);
  const res = buildMemoryIndexResponse({
    query: { projectId: null, hostId: null, provider: null, q: null, limit: MEMORY_INDEX_LIMITS.maxEntries },
    scans,
  });

  assert.equal(scans[0]?.status, "ok");
  assert.equal(res.entries.length, 3);
  assert.deepEqual(
    res.entries.map((entry) => [entry.sourceFile, entry.title]),
    [
      ["AGENTS.md", "Coding Style"],
      ["AGENTS.md", "Safety"],
      ["CLAUDE.md", "Testing"],
    ],
  );
});
