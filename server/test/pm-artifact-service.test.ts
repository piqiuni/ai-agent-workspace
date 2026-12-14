import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import express from "express";
import test, { after } from "node:test";
import type { RegisterArtifactInput } from "../src/pm/artifacts/service.js";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-artifact-"));
process.env.CODEX_HUB_DATA = path.join(root, "data");
const db = await import("../src/db.js");
const service = await import("../src/pm/artifacts/service.js");
const auth = await import("../src/auth.js");
const { createPmArtifactsRouter } = await import("../src/routes/pmArtifacts.js");
const { ARTIFACT_HASH_LIMIT } = await import("../src/pm/artifacts/content.js");
after(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* SQLite lock on Windows */ } });

function fixture(id: string) {
  const repo = path.join(root, id);
  fs.mkdirSync(repo);
  db.createUser({ id, username: id, passwordHash: "test", role: "admin" });
  db.insertProject(id, id, id);
  db.insertHost(id, `h-${id}`, { kind: "local", name: "Local", enabled: true });
  const workspaceId = `w-${id}`;
  db.insertWorkspace({ id: workspaceId, userId: id, projectId: id, hostId: `h-${id}`,
    cwd: repo, branch: null, kind: "checkout", parentWorkspaceId: null });
  db.savePathMapping({ userId: id, hostId: `h-${id}`, workspaceId, localRoot: repo, hostRoot: repo,
    state: "verified", platform: process.platform === "win32" ? "win32" : "posix",
    caseSensitivity: "sensitive", homePath: os.homedir(), verifiedAt: Date.now(), error: null, errorCode: null });
  const input: RegisterArtifactInput = { operationId: "one", title: "Report", kind: "report",
    source: { workspaceId, relativePath: "report.md" } };
  fs.writeFileSync(path.join(repo, "report.md"), "First reviewed report");
  return { repo, id, workspaceId, input };
}

test("index retains both versions and same-name artifacts while stale and missing files cannot replace history", async () => {
  const f = fixture("versions");
  const first = await service.registerArtifact(f.id, f.id, f.input);
  assert.equal(service.artifactPreview(f.id, f.id, first.versionId).text, "First reviewed report");
  fs.writeFileSync(path.join(f.repo, "report.md"), "Second report");
  assert.equal(service.artifactPreview(f.id, f.id, first.versionId).availability, "stale");
  assert.equal(service.artifactPreview(f.id, f.id, first.versionId).text, null);
  const second = await service.registerArtifact(f.id, f.id, {
    ...f.input, operationId: "two", artifactId: first.artifactId,
  });
  assert.equal(second.artifactId, first.artifactId);
  assert.notEqual(second.versionId, first.versionId);
  assert.notEqual(second.digest, first.digest);
  const sameName = await service.registerArtifact(f.id, f.id, { ...f.input, operationId: "separate" });
  assert.notEqual(sameName.artifactId, first.artifactId);
  fs.unlinkSync(path.join(f.repo, "report.md"));
  assert.equal(service.artifactPreview(f.id, f.id, second.versionId).availability, "missing");
  assert.deepEqual(await service.registerArtifact(f.id, f.id, f.input), first);
  assert.equal(service.listProjectArtifacts(f.id, f.id).versions.length, 3);
  await assert.rejects(service.registerArtifact(f.id, f.id, { ...f.input, title: "changed operation" }));
});

test("oversize, SVG, HTML, binary and external artifacts never produce executable preview content", async () => {
  const f = fixture("formats");
  for (const [name, text] of [["file.svg", "<svg onload='alert(1)'/>"], ["file.html", "<script>alert(1)</script>"],
    ["file.bin", "\0binary"]]) {
    fs.writeFileSync(path.join(f.repo, name!), text!);
    const version = await service.registerArtifact(f.id, f.id, { ...f.input, operationId: name!,
      source: { workspaceId: f.workspaceId, relativePath: name! } });
    assert.equal(service.artifactPreview(f.id, f.id, version.versionId).mode, "metadata");
    assert.equal(service.artifactPreview(f.id, f.id, version.versionId).text, null);
  }
  const huge = path.join(f.repo, "huge.md");
  const fd = fs.openSync(huge, "w");
  fs.ftruncateSync(fd, ARTIFACT_HASH_LIMIT + 1); fs.closeSync(fd);
  const large = await service.registerArtifact(f.id, f.id, { ...f.input, operationId: "huge",
    source: { workspaceId: f.workspaceId, relativePath: "huge.md" } });
  assert.equal(large.digest, null);
  assert.equal(service.artifactPreview(f.id, f.id, large.versionId).mode, "metadata");
  const external = await service.registerArtifact(f.id, f.id, { ...f.input, operationId: "external",
    kind: "external", source: { externalUrl: "https://example.invalid/report" } });
  assert.equal(service.artifactPreview(f.id, f.id, external.versionId).availability, "unverified");
  await assert.rejects(service.registerArtifact(f.id, f.id, { ...f.input, operationId: "script",
    kind: "external", source: { externalUrl: "javascript:alert(1)" } }));
});

test("source and provenance reject escaping, foreign workspaces and fabricated Run ownership", async () => {
  const f = fixture("fences"), other = fixture("foreign");
  for (const relativePath of ["../report.md", "/report.md", "C:/report.md", "%2e%2e/report.md", "sub\\report.md"]) {
    await assert.rejects(service.registerArtifact(f.id, f.id, {
      ...f.input, operationId: relativePath, source: { workspaceId: f.workspaceId, relativePath },
    }));
  }
  await assert.rejects(service.registerArtifact(f.id, f.id, { ...f.input, operationId: "foreign",
    source: { workspaceId: other.workspaceId, relativePath: "report.md" } }));
  await assert.rejects(service.registerArtifact(f.id, f.id, { ...f.input, runId: "run_fabricated" }));
  const version = await service.registerArtifact(f.id, f.id, {
    ...f.input, session: { hostId: "made-up" },
  } as RegisterArtifactInput);
  assert.equal(version.session, null);
  assert.throws(() => service.listProjectArtifacts(other.id, f.id));
  assert.throws(() => service.artifactPreview(other.id, f.id, version.versionId));
});

test("explicit human accept and revoke retain immutable evidence, ignore forged actor and never follow task status", async () => {
  const f = fixture("human");
  const version = await service.registerArtifact(f.id, f.id, f.input);
  const input = { operationId: "accept", targetRef: version.canonicalRef,
    artifactRef: version.canonicalRef, versionRef: version.versionRef, action: "accept" as const,
    evidence: [{ artifactRef: version.canonicalRef, versionRef: version.versionRef,
      digest: version.digest, criterionRef: null }], actor: { kind: "human", userId: "forged" }, at: 1 };
  const event = await service.recordArtifactAcceptance(f.id, f.id, input);
  assert.equal(event.actor.userId, f.id);
  assert.notEqual(event.at, 1);
  assert.equal(service.listProjectArtifacts(f.id, f.id).versions[0]!.accepted, true);
  await service.recordArtifactAcceptance(f.id, f.id, { ...input, operationId: "revoke", action: "revoke",
    targetAcceptEventId: event.eventId });
  const result = service.listProjectArtifacts(f.id, f.id).versions[0]!;
  assert.equal(result.accepted, false);
  assert.equal(result.acceptanceEvents.length, 2);
  await assert.rejects(service.recordArtifactAcceptance(f.id, f.id, { ...input, operationId: "bad-digest",
    evidence: [{ ...input.evidence[0]!, digest: "sha256:wrong" }] }));
});

test("artifact HTTP router authenticates before accessing project data and returns structured metadata", async () => {
  const f = fixture("http");
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => {
    (req as { cookies?: Record<string, string> }).cookies = {
      ch_session: String(req.headers.cookie ?? "").replace("ch_session=", ""),
    }; next();
  });
  app.use("/projects/:id/pm", createPmArtifactsRouter());
  const server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}/projects/${f.id}/pm/artifacts`;
  try {
    assert.equal((await fetch(url)).status, 401);
    const headers = { cookie: `ch_session=${auth.createSessionToken(f.id)}`, "content-type": "application/json" };
    const response = await fetch(url, { method: "POST", headers, body: JSON.stringify(f.input) });
    assert.equal(response.status, 201);
    const listed = await fetch(url, { headers }).then(result => result.json()) as { versions: unknown[] };
    assert.equal(listed.versions.length, 1);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});
