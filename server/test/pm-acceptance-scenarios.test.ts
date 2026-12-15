import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test, { after } from "node:test";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-scenarios-"));
process.env.CODEX_HUB_DATA = path.join(root, "data");
const db = await import("../src/db.js");
const { db: database } = await import("../src/db/core.js");
const bindings = await import("../src/db/pmBindings.js");
const coupling = await import("../src/pm/workspaceCoupling.js");
const history = await import("../src/pm/runHistory.js");
const artifacts = await import("../src/pm/artifacts/service.js");
const reviews = await import("../src/pm/reviews/service.js");
const indexes = await import("../src/pm/documentIndexRegistry.js");
// Before the research branch is integrated, explicitly select its locked contract
// checkout. The final integrated run uses this repository without an override.
const contractRoot = process.env.PM_RESEARCH_CONTRACT_ROOT ??
  path.resolve(import.meta.dirname, "../..");
const loadContract = (filename: string) => import(pathToFileURL(path.join(contractRoot, filename)).href);
const { validatePluginManifest } = await loadContract("server/src/plugins/schema.ts");
const { pluginManifestDigest, mutateProjectGrant } =
  await loadContract("server/src/plugins/projectGrantService.ts");
const { ensurePluginProjectGrantsSchema, listPluginProjectGrants } =
  await loadContract("server/src/db/pluginProjectGrants.ts");
const { projectExtensionRegistry } = await loadContract("web/src/lib/projectExtensionRegistry.ts");
const manifest = JSON.parse(fs.readFileSync(path.join(contractRoot,
  "examples/plugins/research/plugin.json"), "utf8"));
const plugin = validatePluginManifest(manifest).plugin;
assert.ok(plugin, "Research manifest must validate against its actual host contract");
after(() => {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* SQLite Windows lock */ }
});

for (const domain of ["software", "research"]) {
  test(`${domain} Markdown links task, Run, accepted artifact and review independently of research plugin`, async () => {
    const id = `scenario-${domain}`;
    const repo = path.join(root, id);
    fs.mkdirSync(path.join(repo, "docs"), { recursive: true });
    db.createUser({ id, username: id, passwordHash: "fixture", role: "admin" });
    db.insertProject(id, id, "Scenario project");
    db.insertHost(id, `${id}-host`, { kind: "local", name: "Local", enabled: true });
    const workspaceId = `${id}-ws`;
    db.insertWorkspace({ id: workspaceId, userId: id, projectId: id, hostId: `${id}-host`,
      cwd: repo, branch: null, kind: "checkout", parentWorkspaceId: null });
    db.savePathMapping({ userId: id, hostId: `${id}-host`, workspaceId,
      localRoot: repo, hostRoot: repo, state: "verified",
      platform: process.platform === "win32" ? "win32" : "posix", caseSensitivity: "sensitive",
      homePath: os.homedir(), verifiedAt: Date.now(), errorCode: null, error: null });
    bindings.setProjectDefinitionWorkspace(id, id, workspaceId);
    after(() => indexes.closeProjectDocumentIndex(id, id));
    const sourcePath = "docs/source.md";
    const source = Buffer.from(`\uFEFF# ${domain}\r\n\r\n${domain === "research"
      ? "research-paper: DOI 10.0000/example\r\nReading status: reading\r\nexperiment: baseline"
      : "Release requirement: preserve offline editing"}\r\n`);
    fs.writeFileSync(path.join(repo, sourcePath), source);
    const adapter = coupling.createAdapterForContext(coupling.resolveProjectPmContext(id, id));
    const task = await adapter.createItem({ title: `${domain} evidence`, status: "ready",
      body: `Source: [original](${sourcePath})` });
    const taskBytes = fs.readFileSync(path.join(repo, task.sourcePath!));
    const identity = history.workItemIdentity(id, id, task.ref);
    const run = history.prepareStartRun(id, identity, { operationId: "scenario-run", role: "primary",
      workspaceId, hostId: `${id}-host`, provider: "codex" }, { source: sourcePath }).run;
    const version = await artifacts.registerArtifact(id, id, {
      operationId: "scenario-artifact", title: `${domain} report`, kind: "report",
      runId: run.id, source: { workspaceId, relativePath: sourcePath },
    });
    assert.equal(version.workItemRef, identity.canonicalRef);
    assert.equal(version.runId, run.id);
    const accepted = await artifacts.recordArtifactAcceptance(id, id, {
      operationId: "scenario-accept", action: "accept", targetRef: identity.canonicalRef,
      artifactRef: version.canonicalRef, versionRef: version.versionRef,
      evidence: [{ artifactRef: version.canonicalRef, versionRef: version.versionRef,
        digest: version.digest, criterionRef: null }],
    });
    const now = new Date();
    const period = { startDate: `${now.getUTCFullYear()}-01-01`,
      endDate: `${now.getUTCFullYear() + 1}-01-01`, timeZone: "UTC" };
    const preview = await reviews.previewProjectReview(id, id, period);
    assert.equal(preview.summary.acceptedTasks.length, 1);
    assert.ok(preview.content.includes(version.versionRef));
    assert.ok(preview.content.includes(accepted.eventId));
    await reviews.saveProjectReview(id, id, { ...preview, confirm: true });
    ensurePluginProjectGrantsSchema(database);
    const digest = pluginManifestDigest(plugin);
    const registry = (plugins = [plugin]) => projectExtensionRegistry({
      projectId: id, plugins, manifests: [{ pluginId: plugin.id, digest }],
      grants: listPluginProjectGrants(database, id, id),
    }, id, {});
    assert.equal(registry().projectPages.length, 0);
    const grant = mutateProjectGrant(database, { userId: id, projectId: id,
      operationId: "scenario-grant", action: "grant", plugin,
      body: { manifestDigest: digest, permissions: plugin.permissions } });
    assert.equal(registry().projectPages.length, 2);
    mutateProjectGrant(database, { userId: id, projectId: id, operationId: "scenario-revoke",
      action: "revoke", grantId: grant.grantId, body: { expectedRevision: grant.revision } });
    assert.equal(registry().projectPages.length, 0);
    assert.equal(registry([]).projectPages.length, 0);
    assert.equal((await adapter.getItem(task.ref))!.status, "ready");
    assert.equal(history.getRunHistory(id, id, run.id).run.state, "outcome_unknown");
    assert.equal(artifacts.artifactPreview(id, id, version.versionId).text, source.toString("utf8").replace(/^\uFEFF/, ""));
    const afterRemoval = await reviews.previewProjectReview(id, id, period);
    assert.ok(afterRemoval.content.includes(version.versionRef));
    assert.equal(afterRemoval.summary.acceptedTasks.length, 1);
    assert.deepEqual(fs.readFileSync(path.join(repo, sourcePath)), source);
    assert.deepEqual(fs.readFileSync(path.join(repo, task.sourcePath!)), taskBytes);
  });
}
