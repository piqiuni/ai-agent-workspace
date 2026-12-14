import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import http from "node:http";
import express from "express";
import { MarkdownTrackerAdapter } from "../src/pm/markdownAdapter.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-templates-"));
process.env.CODEX_HUB_DATA = path.join(root, "data");
const db = await import("../src/db.js");
const bindings = await import("../src/db/pmBindings.js");
const templates = await import("../src/pm/projectTemplates.js");
const yaml = await import("../src/pm/projectDefinitionYaml.js");

after(() => {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* SQLite on Windows */ }
});

function setup(id: string, custom = false) {
  const repo = path.join(root, id);
  fs.mkdirSync(repo);
  const userId = `user-${id}`;
  const workspaceId = `ws-${id}`;
  const hostId = `host-${id}`;
  db.createUser({ id: userId, username: id, passwordHash: "test", role: "admin" });
  db.insertHost(userId, hostId, { name: "Local", kind: "local", enabled: true });
  db.insertProject(userId, id, "Template project");
  db.insertWorkspace({
    id: workspaceId, userId, projectId: id, hostId, cwd: repo,
    branch: null, kind: "checkout", parentWorkspaceId: null,
  });
  db.savePathMapping({
    userId, hostId, workspaceId, localRoot: repo, hostRoot: repo, state: "verified",
    platform: process.platform === "win32" ? "win32" : "posix",
    caseSensitivity: process.platform === "win32" ? "insensitive" : "sensitive",
    homePath: os.homedir(), verifiedAt: Date.now(), errorCode: null, error: null,
  });
  bindings.setProjectDefinitionWorkspace(userId, id, workspaceId);
  if (custom) {
    fs.mkdirSync(path.join(repo, ".sovrel"));
    fs.writeFileSync(path.join(repo, ".sovrel/project.yaml"), yaml.serializeProjectYaml({
      schemaVersion: 2, projectId: id, name: "Custom", areas: [], goals: [],
      documentPaths: yaml.defaultDocumentPaths({ issues: "notes/issues", roadmap: "plans/roadmap.md" }),
    }));
  }
  return { repo, userId, projectId: id };
}

test("minimal preview is zero-write and task without OKR reads through Markdown adapter", async () => {
  const f = setup("minimal");
  const preview = templates.previewProjectTemplates(f.userId, f.projectId, {});
  assert.deepEqual(fs.readdirSync(f.repo), []);
  assert.equal(preview.files.length, 3);
  assert.throws(() => templates.confirmProjectTemplates(f.userId, f.projectId, {}, "stale"),
    { code: "revision_conflict" });
  templates.confirmProjectTemplates(f.userId, f.projectId, {}, preview.previewDigest);
  const task = await new MarkdownTrackerAdapter(f.repo).getItem("MD-EXAMPLE");
  assert.deepEqual(task.keyResultRefs, []);
  assert.equal(fs.existsSync(path.join(f.repo, "AGENTS.md")), false);
  assert.equal(fs.existsSync(path.join(f.repo, "CHANGELOG.md")), false);
});

test("extended custom paths and canonical references survive adapter reading and repeat initialization", async () => {
  const f = setup("extended", true);
  fs.writeFileSync(path.join(f.repo, "AGENTS.md"), Buffer.from([0xff, 0, 13, 10]));
  const input = { preset: "extended" as const };
  const preview = templates.previewProjectTemplates(f.userId, f.projectId, input);
  assert.equal(preview.files.length, 8);
  templates.confirmProjectTemplates(f.userId, f.projectId, input, preview.previewDigest);
  const task = await new MarkdownTrackerAdapter(f.repo, { mdRoot: "notes" }).getItem("MD-EXAMPLE");
  const expected = `sovrel-ref:v1:${JSON.stringify([f.projectId, "kr", "okr:EXAMPLE", "KR-EXAMPLE"])}`;
  assert.deepEqual(task.keyResultRefs, [expected]);
  const bytes = preview.files.map(file => fs.readFileSync(path.join(f.repo, file.path)));
  const again = templates.previewProjectTemplates(f.userId, f.projectId, input);
  assert.ok(again.files.every(file => file.action === "skipped_exists"));
  assert.equal(templates.confirmProjectTemplates(f.userId, f.projectId, input, again.previewDigest).changed, false);
  preview.files.forEach((file, i) => assert.deepEqual(fs.readFileSync(path.join(f.repo, file.path)), bytes[i]));
  assert.deepEqual(fs.readFileSync(path.join(f.repo, "AGENTS.md")), Buffer.from([0xff, 0, 13, 10]));
});

test("independent template selections never point to unselected examples", () => {
  for (const template of templates.PROJECT_TEMPLATE_IDS) {
    const f = setup(`single-${template}`);
    const preview = templates.previewProjectTemplates(f.userId, f.projectId, { templates: [template] });
    const content = preview.files[0]!.content!;
    assert.doesNotMatch(content, /\[Example task\]|\[Roadmap\]|Task: `|Task contribution:/);
    if (template === "task") assert.match(content, /keyResultRefs: \[\]/);
  }
});

test("partial failure requires a fresh preview and preserves already created bytes", () => {
  const f = setup("failure");
  const preview = templates.previewProjectTemplates(f.userId, f.projectId, {});
  const original = fs.linkSync;
  let calls = 0;
  fs.linkSync = ((source, target) => {
    if (++calls === 2) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return original(source, target);
  }) as typeof fs.linkSync;
  try {
    assert.throws(() => templates.confirmProjectTemplates(f.userId, f.projectId, {}, preview.previewDigest),
      { code: "project_init_partial_failure" });
  } finally { fs.linkSync = original; }
  const created = fs.readFileSync(path.join(f.repo, preview.files[0]!.path));
  assert.throws(() => templates.confirmProjectTemplates(f.userId, f.projectId, {}, preview.previewDigest),
    { code: "revision_conflict" });
  const retry = templates.previewProjectTemplates(f.userId, f.projectId, {});
  templates.confirmProjectTemplates(f.userId, f.projectId, {}, retry.previewDigest);
  assert.deepEqual(fs.readFileSync(path.join(f.repo, preview.files[0]!.path)), created);
});

test("concurrent file appearance skips safely and cleanup failures do not stop later writes", () => {
  const f = setup("race");
  const preview = templates.previewProjectTemplates(f.userId, f.projectId, {});
  const originalLink = fs.linkSync;
  const originalRm = fs.rmSync;
  let calls = 0;
  fs.linkSync = ((source, target) => {
    if (++calls === 1) fs.writeFileSync(target, "concurrent user bytes");
    return originalLink(source, target);
  }) as typeof fs.linkSync;
  fs.rmSync = (() => { throw new Error("cleanup denied"); }) as typeof fs.rmSync;
  try {
    const result = templates.confirmProjectTemplates(f.userId, f.projectId, {}, preview.previewDigest);
    assert.deepEqual(result.files.map(file => file.action), ["skipped_exists", "created", "created"]);
  } finally {
    fs.linkSync = originalLink;
    fs.rmSync = originalRm;
  }
  assert.equal(fs.readFileSync(path.join(f.repo, preview.files[0]!.path), "utf8"), "concurrent user bytes");
});

test("HTTP preview and confirmation enforce authentication and project ownership", async () => {
  const f = setup("http");
  const other = setup("http-other");
  const auth = await import("../src/auth.js");
  const { createPmTemplatesRouter } = await import("../src/routes/pmTemplates.js");
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const value = String(req.headers.cookie ?? "").replace(/^ch_session=/, "");
    (req as { cookies?: Record<string, string> }).cookies = { ch_session: value };
    next();
  });
  app.use("/api/projects/:id/pm/templates", createPmTemplatesRouter());
  const server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const endpoint = `http://127.0.0.1:${address.port}/api/projects/${f.projectId}/pm/templates`;
  const request = (action: string, body: unknown, userId?: string) => fetch(`${endpoint}/${action}`, {
    method: "POST", headers: {
      "content-type": "application/json",
      ...(userId ? { cookie: `ch_session=${auth.createSessionToken(userId)}` } : {}),
    }, body: JSON.stringify(body),
  });
  try {
    assert.equal((await request("preview", {})).status, 401);
    assert.equal((await request("preview", {}, other.userId)).status, 404);
    const previewResponse = await request("preview", {}, f.userId);
    assert.equal(previewResponse.status, 200);
    const preview = await previewResponse.json() as { previewDigest: string };
    assert.equal((await request("confirm", { previewDigest: "stale" }, f.userId)).status, 409);
    assert.equal((await request("confirm", preview, f.userId)).status, 200);
    assert.equal((await request("preview", { templates: ["unknown"] }, f.userId)).status, 400);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
