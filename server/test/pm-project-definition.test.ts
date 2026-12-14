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
