import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import express from "express";
import test, { after } from "node:test";
import { renderReviewDraft } from "../src/pm/reviews/draft.js";
import { summarizeReview } from "../src/pm/reviews/summary.js";
import { ensureArtifactLedger, appendArtifactAcceptance, artifactReference } from "../src/pm/artifacts/ledger.js";
import { MarkdownTrackerAdapter } from "../src/pm/markdownAdapter.js";
import { listenOnEphemeralPort } from "./ephemeral-port.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-reviews-"));
process.env.CODEX_HUB_DATA = path.join(root, "data");
const db = await import("../src/db.js");
const core = await import("../src/db/core.js");
const bindings = await import("../src/db/pmBindings.js");
const reviews = await import("../src/pm/reviews/service.js");
const indexes = await import("../src/pm/documentIndexRegistry.js");
after(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* SQLite Windows */ } });
const period = { startDate: "2026-12-01", endDate: "2027-01-01", timeZone: "UTC" };
function setup(id: string) {
  const repo = path.join(root, id); fs.mkdirSync(repo);
  const userId = `user-${id}`, hostId = `host-${id}`, workspaceId = `ws-${id}`;
  db.createUser({ id: userId, username: id, passwordHash: "test", role: "admin" });
  db.insertHost(userId, hostId, { name: "Local", kind: "local", enabled: true });
  db.insertProject(userId, id, "Review project");
  db.insertWorkspace({ id: workspaceId, userId, projectId: id, hostId, cwd: repo,
    branch: null, kind: "checkout", parentWorkspaceId: null });
  db.savePathMapping({ userId, hostId, workspaceId, localRoot: repo, hostRoot: repo, state: "verified",
    platform: process.platform === "win32" ? "win32" : "posix",
    caseSensitivity: process.platform === "win32" ? "insensitive" : "sensitive",
    homePath: os.homedir(), verifiedAt: Date.now(), errorCode: null, error: null });
  bindings.setProjectDefinitionWorkspace(userId, id, workspaceId);
  after(() => indexes.closeProjectDocumentIndex(userId, id));
  return { repo, userId, projectId: id };
}

test("review preview opens legacy projects with zero file and database writes; confirmation is single-use", async () => {
  const f = setup("zero-write");
  const tables = core.db.prepare("SELECT name FROM sqlite_master ORDER BY name").all();
  const changes = core.db.prepare("SELECT total_changes() AS n").get();
  const preview = await reviews.previewProjectReview(f.userId, f.projectId, period);
  assert.deepEqual(fs.readdirSync(f.repo), []);
  assert.deepEqual(core.db.prepare("SELECT name FROM sqlite_master ORDER BY name").all(), tables);
  assert.deepEqual(core.db.prepare("SELECT total_changes() AS n").get(), changes);
  assert.equal(preview.summary.acceptedTasks.length, 0);
  assert.match(preview.content, /No human-accepted tasks/);
  assert.ok(preview.path.startsWith("docs/reviews/"));
  await assert.rejects(reviews.saveProjectReview(f.userId, f.projectId, {
    previewId: preview.previewId, previewDigest: preview.previewDigest, confirm: false,
  }), { code: "validation_failed" });
  const saved = await reviews.saveProjectReview(f.userId, f.projectId, { ...preview, confirm: true });
  assert.equal(saved.saved, true);
  await assert.rejects(reviews.saveProjectReview(f.userId, f.projectId, { ...preview, confirm: true }),
    { code: "review_preview_unavailable" });
  const repeat = await reviews.previewProjectReview(f.userId, f.projectId, period);
  assert.equal(repeat.changed, false);
  assert.equal((await reviews.saveProjectReview(f.userId, f.projectId, { ...repeat, confirm: true })).changed, false);
});

test("regeneration preserves CRLF, human prose and notes and offers exact comparison", () => {
  const summary = summarizeReview({ projectId: "p", trackerInstanceId: "markdown", period,
    sampledAt: Date.parse("2027-01-02"), items: [], acceptance: [], okrDocuments: [], sourceAvailable: () => false });
  const first = renderReviewDraft(summary, null, "Manual note");
  const edited = "\uFEFFHeader stays\r\n" + first.content.replace(/\n/g, "\r\n") + "\r\nTrailing custom prose";
  const next = renderReviewDraft(summary, edited);
  assert.equal(next.content, edited);
  assert.equal(next.notes, "Manual note");
  const changed = renderReviewDraft(summary, edited, "Updated note");
  assert.ok(changed.content.startsWith("\uFEFFHeader stays\r\n"));
  assert.ok(changed.content.endsWith("\r\nTrailing custom prose"));
  assert.equal(changed.comparison.before, edited);
  assert.match(changed.content, /Updated note/);
  assert.throws(() => renderReviewDraft(summary, edited.replace("sovrel-review:generated:end", "edited")),
    { code: "review_markers_conflict" });
});

test("stale review, task source edits and ownership mismatches prevent saving", async () => {
  const f = setup("conflicts");
  const adapter = new MarkdownTrackerAdapter(f.repo);
  const item = await adapter.createItem({ title: "Original" });
  const initial = await reviews.previewProjectReview(f.userId, f.projectId, { ...period, notes: "Keep" });
  await reviews.saveProjectReview(f.userId, f.projectId, { ...initial, confirm: true });
  const stale = await reviews.previewProjectReview(f.userId, f.projectId, period);
  const target = path.join(f.repo, stale.path);
  fs.appendFileSync(target, "\nHuman external edit");
  const bytes = fs.readFileSync(target);
  await assert.rejects(reviews.saveProjectReview(f.userId, f.projectId, { ...stale, confirm: true }),
    { code: "revision_conflict" });
  assert.deepEqual(fs.readFileSync(target), bytes);
  const another = await reviews.previewProjectReview(f.userId, f.projectId, period);
  await adapter.updateItem(item.ref, { title: "External task change" });
  await assert.rejects(reviews.saveProjectReview(f.userId, f.projectId, { ...another, confirm: true }),
    { code: "revision_conflict" });
  const scoped = await reviews.previewProjectReview(f.userId, f.projectId, period);
  await assert.rejects(reviews.saveProjectReview("another-user", f.projectId, { ...scoped, confirm: true }),
    { code: "review_preview_unavailable" });
  assert.deepEqual(fs.readFileSync(target), bytes);
});

test("actual human acceptance ledger is scoped, deduplicated and revoked on regeneration; missing sources retain references", async () => {
  const f = setup("ledger");
  const adapter = new MarkdownTrackerAdapter(f.repo);
  const item = await adapter.createItem({ title: "Accepted work", status: "done" });
  ensureArtifactLedger(core.db);
  const targetRef = `sovrel-ref:v1:${JSON.stringify([f.projectId, "work-item", "markdown", item.ref])}`;
  const artifactRef = artifactReference(f.projectId, "artifact_one");
  const versionRef = artifactReference(f.projectId, "artifact_one", "artifact-version_one");
  const accepted = appendArtifactAcceptance(core.db, f.userId, f.projectId, {
    operationId: "accept", targetRef, artifactRef, versionRef, action: "accept", evidence: [],
  }, { now: () => Date.parse("2026-12-05"), assertVersion: () => {} });
  const first = await reviews.previewProjectReview(f.userId, f.projectId, period);
  assert.equal(first.summary.acceptedTasks.length, 1);
  assert.ok(first.content.includes(versionRef));
  assert.ok(first.content.includes(accepted.eventId));
  assert.equal(first.summary.artifacts[0]?.available, false);
  await reviews.saveProjectReview(f.userId, f.projectId, { ...first, confirm: true });
  const staleLedger = await reviews.previewProjectReview(f.userId, f.projectId, period);
  appendArtifactAcceptance(core.db, f.userId, f.projectId, {
    operationId: "revoke", targetRef, artifactRef, versionRef, action: "revoke",
    targetAcceptEventId: accepted.eventId, evidence: [],
  }, { now: () => Date.parse("2026-12-06"), assertVersion: () => {} });
  await assert.rejects(reviews.saveProjectReview(f.userId, f.projectId, { ...staleLedger, confirm: true }),
    { code: "revision_conflict" });
  const revoked = await reviews.previewProjectReview(f.userId, f.projectId, period);
  assert.equal(revoked.summary.acceptedTasks.length, 0);
  assert.equal(revoked.summary.revocations.length, 1);
  assert.equal(revoked.changed, true);
});

test("symlinked review directories cannot redirect previews or writes", async t => {
  const f = setup("symlink");
  const outside = path.join(root, "outside"); fs.mkdirSync(outside);
  fs.mkdirSync(path.join(f.repo, "docs"));
  try { fs.symlinkSync(outside, path.join(f.repo, "docs/reviews"), process.platform === "win32" ? "junction" : "dir"); }
  catch (error) { t.skip(String(error)); return; }
  await assert.rejects(reviews.previewProjectReview(f.userId, f.projectId, period), { status: 403 });
  assert.deepEqual(fs.readdirSync(outside), []);
});

test("custom review directories are normalized and externally created drafts cause conflicts", async () => {
  const f = setup("custom-directory");
  const yaml = await import("../src/pm/projectDefinitionYaml.js");
  assert.throws(() => yaml.defaultDocumentPaths({ reviews: "." }), { code: "path_forbidden" });
  fs.mkdirSync(path.join(f.repo, ".sovrel"));
  fs.writeFileSync(path.join(f.repo, ".sovrel/project.yaml"), yaml.serializeProjectYaml({
    schemaVersion: 2, projectId: f.projectId, name: "Review project",
    areas: [], goals: [], scope: null, documentPaths: yaml.defaultDocumentPaths({ reviews: "notes/reviews" }),
  }));
  const preview = await reviews.previewProjectReview(f.userId, f.projectId, period);
  assert.equal(path.posix.dirname(preview.path), "notes/reviews");
  assert.ok(!preview.path.startsWith("./"));
  const target = path.join(f.repo, preview.path);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, "External newly created review");
  await assert.rejects(reviews.saveProjectReview(f.userId, f.projectId, { ...preview, confirm: true }),
    { code: "revision_conflict" });
  assert.equal(fs.readFileSync(target, "utf8"), "External newly created review");
});

test("review routes enforce authentication, ownership, period validation and explicit confirmation", async () => {
  const f = setup("http");
  const other = setup("http-other");
  const auth = await import("../src/auth.js");
  const { createPmReviewsRouter } = await import("../src/routes/pmReviews.js");
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => {
    (req as { cookies?: Record<string, string> }).cookies = {
      ch_session: String(req.headers.cookie ?? "").replace(/^ch_session=/, ""),
    };
    next();
  });
  app.use("/api/projects/:id/pm/reviews", createPmReviewsRouter());
  const listener = await listenOnEphemeralPort(() => http.createServer(app));
  const request = (action: string, body: unknown, userId?: string) =>
    fetch(`${listener.url}/api/projects/${f.projectId}/pm/reviews/${action}`, {
      method: "POST", headers: { "content-type": "application/json",
        ...(userId ? { cookie: `ch_session=${auth.createSessionToken(userId)}` } : {}) },
      body: JSON.stringify(body),
    });
  try {
    assert.equal((await request("preview", period)).status, 401);
    assert.equal((await request("preview", period, other.userId)).status, 404);
    assert.equal((await request("preview", { ...period, startDate: "invalid" }, f.userId)).status, 400);
    const response = await request("preview", period, f.userId);
    assert.equal(response.status, 200);
    const preview = await response.json() as { previewId: string; previewDigest: string };
    assert.deepEqual(fs.readdirSync(f.repo), []);
    assert.equal((await request("save", preview, f.userId)).status, 400);
    assert.equal((await request("save", { ...preview, confirm: true }, f.userId)).status, 200);
    assert.equal((await request("save", { ...preview, confirm: true }, f.userId)).status, 409);
  } finally {
    await new Promise<void>((resolve, reject) => listener.server.close(error => error ? reject(error) : resolve()));
  }
});
