import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-definition-"));
process.env.CODEX_HUB_DATA = path.join(root, "data");
const db = await import("../src/db.js");
const bindings = await import("../src/db/pmBindings.js");
const definition = await import("../src/pm/projectDefinition.js");
const initialization = await import("../src/pm/projectDefinitionInit.js");
const config = await import("../src/pm/projectDefinitionConfig.js");
const yaml = await import("../src/pm/projectDefinitionYaml.js");

after(() => {
  try {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    // Windows keeps the open SQLite fixture locked until the test process exits.
  }
});

function setup(id: string) {
  const repo = path.join(root, id);
  fs.mkdirSync(repo, { recursive: true });
  const userId = `user-${id}`;
  db.createUser({ id: userId, username: id, passwordHash: "test", role: "admin" });
  db.insertHost(userId, `host-${id}`, { name: "Local", kind: "local", enabled: true });
  db.insertProject(userId, id, "Same name");
  db.insertWorkspace({
    id: `ws-${id}`, userId, projectId: id, hostId: `host-${id}`,
    cwd: repo, branch: null, kind: "checkout", parentWorkspaceId: null,
  });
  db.savePathMapping({
    userId, hostId: `host-${id}`, workspaceId: `ws-${id}`,
    localRoot: repo, hostRoot: repo, state: "verified",
    platform: process.platform === "win32" ? "win32" : "posix",
    caseSensitivity: process.platform === "win32" ? "insensitive" : "sensitive",
    homePath: os.homedir(), verifiedAt: Date.now(), errorCode: null, error: null,
  });
  return { repo, userId, projectId: id, workspaceId: `ws-${id}` };
}

test("explicit source selection and initialization preserve empty and existing projects", () => {
  const fixture = setup("empty");
  const { repo, userId, projectId, workspaceId } = fixture;
  const selection = definition.getProjectDefinitionSelection(userId, projectId);
  assert.equal(selection.requiresWorkspaceSelection, true);
  assert.deepEqual(fs.readdirSync(repo), []);
  assert.throws(() => definition.getProjectDefinitionForResolution(userId, projectId),
    { code: "config_source_ambiguous" });
  const source = definition.previewProjectDefinitionSource(userId, projectId, workspaceId, "select");
  assert.deepEqual(fs.readdirSync(repo), []);
  definition.confirmProjectDefinitionSource(userId, projectId, workspaceId, source.previewDigest, "select");
  const preview = initialization.previewProjectInitialization(userId, projectId, {}, "init");
  assert.equal(preview.files.filter((file) => file.action === "would_create").length, 2);
  assert.deepEqual(fs.readdirSync(repo), []);
  assert.throws(() => initialization.confirmProjectInitialization(userId, projectId, {}, "stale", "init"),
    { code: "revision_conflict" });
  initialization.confirmProjectInitialization(userId, projectId, {}, preview.previewDigest, "init");
  const bytes = fs.readFileSync(path.join(repo, ".sovrel/project.yaml"));
  const again = initialization.previewProjectInitialization(userId, projectId, {}, "again");
  assert.equal(again.changed, false);
  assert.equal(initialization.confirmProjectInitialization(userId, projectId, {}, again.previewDigest, "again").changed, false);
  assert.deepEqual(fs.readFileSync(path.join(repo, ".sovrel/project.yaml")), bytes);
  assert.equal(config.readProjectDefinitionSource(repo, { id: projectId, name: "Moved" }).definition.projectId, projectId);
  const moved = path.join(root, "moved");
  fs.cpSync(repo, moved, { recursive: true });
  assert.equal(config.readProjectDefinitionSource(moved, { id: projectId, name: "Moved" }).definition.projectId, projectId);
  assert.equal(definition.archiveProjectDefinition(userId, projectId, "done", "archive").changed, true);
  assert.equal(definition.archiveProjectDefinition(userId, projectId, null, "archive").changed, false);
  assert.ok(fs.existsSync(path.join(repo, "docs/PROJECT.md")));
  assert.equal(definition.restoreProjectDefinition(userId, projectId, "restore").archive.state, "active");
  assert.equal(bindings.getProjectDefinitionWorkspaceId(userId, projectId), workspaceId);
});

test("legacy read is zero-write and keeps custom paths during explicit migration", () => {
  const { repo, userId, projectId, workspaceId } = setup("legacy");
  fs.mkdirSync(path.join(repo, ".sovrel"));
  const legacy = JSON.stringify({ schemaVersion: 1, mdRoot: "notes", roadmapPath: "plans/roadmap.md" });
  fs.writeFileSync(path.join(repo, ".sovrel/pm.json"), legacy);
  const snapshot = config.readProjectDefinitionSource(repo, { id: projectId, name: "Same name" });
  assert.equal(snapshot.definition.documentPaths.issues, "notes/issues");
  assert.equal(fs.readFileSync(path.join(repo, ".sovrel/pm.json"), "utf8"), legacy);
  assert.equal(fs.existsSync(path.join(repo, ".sovrel/project.yaml")), false);
  bindings.setProjectDefinitionWorkspace(userId, projectId, workspaceId);
  const conflict = initialization.previewProjectInitialization(userId, projectId,
    { documentPaths: { roadmap: "different.md" } }, "preview");
  assert.equal(conflict.conflicts[0]?.code, "config_source_conflict");
  const preview = initialization.previewProjectInitialization(userId, projectId, {}, "preview");
  initialization.confirmProjectInitialization(userId, projectId, {}, preview.previewDigest, "confirm");
  assert.equal(config.readProjectDefinitionSource(repo, { id: projectId, name: "Same name" }).conflicts.length, 0);
  assert.equal(fs.readFileSync(path.join(repo, ".sovrel/pm.json"), "utf8"), legacy);
});

test("ambiguous source selection keeps every candidate and its availability", () => {
  const fixture = setup("candidates");
  db.insertWorkspace({
    id: "ws-candidates-offline",
    userId: fixture.userId,
    projectId: fixture.projectId,
    hostId: `host-${fixture.projectId}`,
    cwd: path.join(root, "missing-candidate"),
    branch: "offline",
    kind: "worktree",
    parentWorkspaceId: fixture.workspaceId,
  });
  const selection = definition.getProjectDefinitionSelection(
    fixture.userId,
    fixture.projectId,
  );
  assert.equal(selection.requiresWorkspaceSelection, true);
  assert.equal(selection.bindingWorkspaceId, null);
  assert.equal(selection.candidates.length, 2);
  assert.equal(selection.candidates[0]?.workspaceId, fixture.workspaceId);
  assert.equal(selection.candidates[0]?.available, true);
  assert.equal(selection.candidates[1]?.workspaceId, "ws-candidates-offline");
  assert.equal(selection.candidates[1]?.available, false);
  assert.equal(selection.candidates[1]?.branch, "offline");
  assert.deepEqual(fs.readdirSync(fixture.repo), []);
});

test("project definitions reject unsafe paths and preserve semantic fields through serialization", () => {
  for (const unsafe of ["../outside", "C:/private", "/tmp/private", ".git/config"]) {
    assert.throws(() => yaml.defaultDocumentPaths({ project: unsafe }), { code: "path_forbidden" });
  }
  const original = {
    schemaVersion: 2 as const, projectId: "stable", name: "Project",
    areas: [{ name: "Research", owner: null }], goals: [{ id: "g1", title: "Publish" }],
    scope: "Local", documentPaths: yaml.defaultDocumentPaths(),
  };
  const parsed = yaml.parseProjectYaml(yaml.serializeProjectYaml(original));
  assert.deepEqual(yaml.mergeProjectDefinitionSources(parsed, null).definition, original);
});

test("initialization never replaces a file created concurrently after preview", () => {
  const { repo, userId, projectId, workspaceId } = setup("concurrent");
  bindings.setProjectDefinitionWorkspace(userId, projectId, workspaceId);
  const preview = initialization.previewProjectInitialization(userId, projectId, {}, "preview");
  const originalLink = fs.linkSync;
  let injected = false;
  fs.linkSync = ((source, destination) => {
    if (!injected) {
      injected = true;
      fs.writeFileSync(destination, "concurrent user file");
    }
    return originalLink(source, destination);
  }) as typeof fs.linkSync;
  try {
    assert.throws(() => initialization.confirmProjectInitialization(
      userId, projectId, {}, preview.previewDigest, "confirm",
    ), { code: "project_init_partial_failure" });
  } finally {
    fs.linkSync = originalLink;
  }
  assert.equal(fs.readFileSync(path.join(repo, ".sovrel/project.yaml"), "utf8"), "concurrent user file");
});

test("partial permission failure preserves completed files and recovers on a fresh preview", () => {
  const { repo, userId, projectId, workspaceId } = setup("permission");
  bindings.setProjectDefinitionWorkspace(userId, projectId, workspaceId);
  const preview = initialization.previewProjectInitialization(userId, projectId, {}, "preview");
  const originalLink = fs.linkSync;
  let calls = 0;
  fs.linkSync = ((source, destination) => {
    if (++calls === 2) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return originalLink(source, destination);
  }) as typeof fs.linkSync;
  try {
    assert.throws(() => initialization.confirmProjectInitialization(
      userId, projectId, {}, preview.previewDigest, "confirm",
    ), (error: unknown) => {
      const failure = error as { code: string; details: { result: { partial: boolean; files: Array<{ code: string }> } } };
      assert.equal(failure.code, "project_init_partial_failure");
      assert.equal(failure.details.result.partial, true);
      assert.equal(failure.details.result.files[1]?.code, "path_forbidden");
      return true;
    });
  } finally {
    fs.linkSync = originalLink;
  }
  const yamlBytes = fs.readFileSync(path.join(repo, ".sovrel/project.yaml"));
  const retry = initialization.previewProjectInitialization(userId, projectId, {}, "retry");
  assert.equal(retry.files[0]?.action, "skipped_exists");
  initialization.confirmProjectInitialization(userId, projectId, {}, retry.previewDigest, "retry");
  assert.deepEqual(fs.readFileSync(path.join(repo, ".sovrel/project.yaml")), yamlBytes);
  assert.ok(fs.existsSync(path.join(repo, "docs/PROJECT.md")));
});

test("same-name projects remain distinct and escaping directory links are rejected", () => {
  const first = setup("same-first");
  const second = setup("same-second");
  assert.equal(config.readProjectDefinitionSource(first.repo, { id: first.projectId, name: "Same name" }).definition.projectId, first.projectId);
  assert.equal(config.readProjectDefinitionSource(second.repo, { id: second.projectId, name: "Same name" }).definition.projectId, second.projectId);
  bindings.setProjectDefinitionWorkspace(first.userId, first.projectId, first.workspaceId);
  const outside = path.join(root, "outside-link");
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(first.repo, "docs"), process.platform === "win32" ? "junction" : "dir");
  const preview = initialization.previewProjectInitialization(first.userId, first.projectId, {}, "link");
  assert.equal(preview.files.find((file) => file.path === "docs/PROJECT.md")?.action, "conflict");
  assert.deepEqual(fs.readdirSync(outside), []);
});

test("read-only parent preflight fails without creating files", () => {
  const { repo, userId, projectId, workspaceId } = setup("readonly");
  bindings.setProjectDefinitionWorkspace(userId, projectId, workspaceId);
  const originalAccess = fs.accessSync;
  fs.accessSync = ((target, mode) => {
    if (String(target) === repo && mode === fs.constants.W_OK) {
      throw Object.assign(new Error("read only"), { code: "EACCES" });
    }
    return originalAccess(target, mode);
  }) as typeof fs.accessSync;
  try {
    const preview = initialization.previewProjectInitialization(userId, projectId, {}, "readonly");
    assert.equal(preview.conflicts.length, 2);
    assert.ok(preview.conflicts.every((file) => file.code === "path_forbidden"));
    assert.deepEqual(fs.readdirSync(repo), []);
  } finally {
    fs.accessSync = originalAccess;
  }
});
