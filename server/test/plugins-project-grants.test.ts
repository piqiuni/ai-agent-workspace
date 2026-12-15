import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  ensurePluginProjectGrantsSchema, listPluginProjectGrants,
} from "../src/db/pluginProjectGrants.js";
import { mutateProjectGrant, pluginManifestDigest } from "../src/plugins/projectGrantService.js";
import { validatePluginManifest } from "../src/plugins/schema.js";
import { projectExtensionRegistry } from "../../web/src/lib/projectExtensionRegistry.js";

const manifest = JSON.parse(fs.readFileSync(
  new URL("../../examples/plugins/project-evidence/plugin.json", import.meta.url), "utf8",
));
const validated = validatePluginManifest(manifest);
assert.ok(validated.valid, JSON.stringify(validated.errors));
const plugin = validated.plugin!;
function fixture(filename = ":memory:") {
  const database = new DatabaseSync(filename);
  database.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE users(id TEXT PRIMARY KEY);
    CREATE TABLE projects(id TEXT PRIMARY KEY,user_id TEXT NOT NULL);
    INSERT INTO users VALUES ('owner'),('other');
    INSERT INTO projects VALUES ('project-a','owner'),('project-b','owner'),('project-c','other');`);
  ensurePluginProjectGrantsSchema(database);
  ensurePluginProjectGrantsSchema(database);
  return database;
}
function request(operationId = "operation-grant-1") {
  return { userId: "owner", projectId: "project-a", operationId,
    action: "grant" as const, plugin, body: {
      pluginId: plugin.id, permissions: plugin.permissions,
      manifestDigest: pluginManifestDigest(plugin),
    } };
}
test("durable grants isolate owners/projects, replay identical receipts and retain revoked history", () => {
  const db = fixture();
  try {
    const grant = mutateProjectGrant(db, request());
    assert.deepEqual(mutateProjectGrant(db, request()), grant);
    assert.equal(listPluginProjectGrants(db, "owner", "project-b").length, 0);
    assert.equal(listPluginProjectGrants(db, "other", "project-a").length, 0);
    assert.throws(() => mutateProjectGrant(db, { ...request(), projectId: "project-c" }),
      { code: "project_not_found" });
    assert.throws(() => mutateProjectGrant(db, { ...request(), projectId: "project-b" }),
      { code: "conflict" });
    assert.throws(() => mutateProjectGrant(db, request("operation-grant-2")), { code: "conflict" });
    const revoke = { userId: "owner", projectId: "project-a", operationId: "operation-revoke-1",
      action: "revoke" as const, grantId: grant.grantId, body: { expectedRevision: 1 } };
    const revoked = mutateProjectGrant(db, revoke);
    assert.equal(revoked.status, "revoked");
    assert.equal(revoked.revision, 2);
    assert.deepEqual(mutateProjectGrant(db, revoke), revoked);
    assert.throws(() => mutateProjectGrant(db, { ...revoke, operationId: "operation-revoke-2" }),
      { code: "revision_conflict" });
    mutateProjectGrant(db, request("operation-regrant-1"));
    assert.deepEqual(listPluginProjectGrants(db, "owner", "project-a").map(g => g.status).sort(),
      ["active", "revoked"]);
  } finally { db.close(); }
});
test("file-backed grants and receipts survive database reopen without changing business rows", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "project-grant-restart-"));
  const filename = path.join(directory, "grants.sqlite");
  let db = fixture(filename);
  try {
    const grant = mutateProjectGrant(db, request());
    db.close();
    db = new DatabaseSync(filename);
    ensurePluginProjectGrantsSchema(db);
    assert.deepEqual(listPluginProjectGrants(db, "owner", "project-a"), [grant]);
    assert.deepEqual(mutateProjectGrant(db, request()), grant);
    assert.deepEqual(db.prepare("SELECT id FROM projects ORDER BY id").all().map(row => row.id),
      ["project-a", "project-b", "project-c"]);
  } finally {
    db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
test("manifest changes, changed permissions and changed idempotent payloads fail closed", () => {
  const db = fixture();
  try {
    assert.throws(() => mutateProjectGrant(db, { ...request(), body: {
      ...request().body, manifestDigest: "outdated",
    } }), { code: "revision_conflict" });
    assert.throws(() => mutateProjectGrant(db, { ...request(), body: {
      ...request().body, permissions: [],
    } }), { code: "validation_failed" });
    mutateProjectGrant(db, request());
    assert.throws(() => mutateProjectGrant(db, { ...request(), body: {
      ...request().body, manifestDigest: "changed",
    } }), { code: "conflict" });
  } finally { db.close(); }
});
test("registry re-evaluates global state, project identity, digest, revocation and namespace collisions", () => {
  const db = fixture();
  try {
    const grant = mutateProjectGrant(db, request());
    const response = { projectId: "project-a", plugins: [plugin], grants: [grant],
      manifests: [{ pluginId: plugin.id, digest: pluginManifestDigest(plugin) }] };
    const registry = projectExtensionRegistry(response, "project-a", {});
    assert.equal(registry.projectPages.length, 1);
    assert.equal(registry.taskFields.length, 1);
    assert.equal(registry.artifactTypes.length, 1);
    assert.equal(projectExtensionRegistry(response, "project-b", {}).projectPages.length, 0);
    assert.equal(projectExtensionRegistry({} as typeof response, "project-a", {}).projectPages.length, 0);
    assert.equal(projectExtensionRegistry(response, "project-a", { [plugin.id]: false }).projectPages.length, 0);
    assert.equal(projectExtensionRegistry({ ...response, manifests: [] }, "project-a", {}).taskFields.length, 0);
    assert.equal(projectExtensionRegistry({ ...response, grants: [{ ...grant, status: "revoked" }] },
      "project-a", {}).artifactTypes.length, 0);
    assert.equal(projectExtensionRegistry({ ...response, plugins: [plugin, plugin] },
      "project-a", {}).projectPages.length, 0);
    assert.equal(JSON.stringify(grant), JSON.stringify(response.grants[0]));
  } finally { db.close(); }
});
test("twenty isolated namespaces with same field names coexist; legacy plugins expose no project slots", () => {
  const plugins = Array.from({ length: 20 }, (_, i) => {
    const result = validatePluginManifest({ ...manifest, id: `evidence-${i}` });
    assert.ok(result.valid);
    return result.plugin!;
  });
  const legacy = validatePluginManifest({ schemaVersion: "sovrel-plugin-v1",
    id: "legacy-test", version: "1.0.0", displayName: "Legacy", description: "",
    entrySlot: "extensions", capabilities: ["readonly-panel"], panelSummary: "Legacy" });
  assert.ok(legacy.valid);
  const v2 = validatePluginManifest({ schemaVersion: "sovrel-plugin-v2",
    id: "legacy-v2", version: "1.0.0", displayName: "Legacy v2", description: "",
    entrySlot: "extensions", capabilities: ["readonly-panel"], panelSummary: "Legacy v2" });
  assert.ok(v2.valid);
  const grants = plugins.map((value, i) => ({
    grantId: `grant-${i}`, projectId: "project-a", pluginId: value.id, namespace: value.namespace,
    permissions: value.permissions, manifestDigest: pluginManifestDigest(value),
    status: "active" as const, grantedAt: 1, revokedAt: null, revision: 1,
  }));
  const registry = projectExtensionRegistry({ projectId: "project-a",
    plugins: [...plugins, legacy.plugin!, v2.plugin!], grants,
    manifests: plugins.map(value => ({ pluginId: value.id, digest: pluginManifestDigest(value) })),
  }, "project-a", {});
  assert.equal(registry.taskFields.length, 20);
  assert.equal(new Set(registry.taskFields.map(value => value.contributionId)).size, 20);
});
