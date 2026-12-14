import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { listenOnEphemeralPort } from "./ephemeral-port.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-okr-http-"));
process.env.CODEX_HUB_DATA = path.join(root, "data");
const db = await import("../src/db.js");
const auth = await import("../src/auth.js");
const bindings = await import("../src/db/pmBindings.js");
const yaml = await import("../src/pm/projectDefinitionYaml.js");
const registry = await import("../src/pm/documentIndexRegistry.js");
const { createPmOkrRouter } = await import("../src/routes/pmOkr.js");

test("OKR HTTP reads authorize each project, preserve legacy emptiness and fence evidence writes", async () => {
  const user = db.createUser({ id: "owner", username: "owner", passwordHash: "test", role: "admin" });
  const stranger = db.createUser({ id: "stranger", username: "stranger", passwordHash: "test", role: "member" });
  for (const id of ["a", "b"]) {
    const repo = path.join(root, id);
    fs.mkdirSync(repo);
    db.insertHost(user.id, id, { name: "Local", kind: "local", enabled: true });
    db.insertProject(user.id, id, id);
    db.insertWorkspace({ id, userId: user.id, projectId: id, hostId: id, cwd: repo,
      branch: null, kind: "checkout", parentWorkspaceId: null });
    db.savePathMapping({ userId: user.id, hostId: id, workspaceId: id, localRoot: repo, hostRoot: repo,
      state: "verified", platform: process.platform === "win32" ? "win32" : "posix",
      caseSensitivity: "sensitive", homePath: os.homedir(), verifiedAt: Date.now(), errorCode: null, error: null });
    bindings.setProjectDefinitionWorkspace(user.id, id, id);
  }
  const source = "# 2027 Q1 OKR\n## O-1 Goal\n### KR-1 Result\n- kind: count\n- baseline: 0\n- target: 1\n- current: null\n";
  fs.mkdirSync(path.join(root, "a/.sovrel"), { recursive: true });
  fs.writeFileSync(path.join(root, "a/.sovrel/project.yaml"), yaml.serializeProjectYaml({
    schemaVersion: 2, projectId: "a", name: "a", areas: [], goals: [], documentPaths: yaml.defaultDocumentPaths(),
  }));
  fs.mkdirSync(path.join(root, "a/docs/okr"), { recursive: true });
  const file = path.join(root, "a/docs/okr/q1.md");
  fs.writeFileSync(file, source);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as { cookies?: Record<string, string> }).cookies = Object.fromEntries(
      String(req.headers.cookie ?? "").split(";").map(part => part.trim().split("=")).filter(pair => pair.length === 2));
    next();
  });
  app.use("/projects/:id/pm", createPmOkrRouter());
  const { server, url } = await listenOnEphemeralPort(() => http.createServer(app));
  const headers = { cookie: `ch_session=${auth.createSessionToken(user.id)}`, "content-type": "application/json" };
  const event = { projectId: "a", cycle: "2027-Q1", krId: "KR-1", eventId: "one",
    timestamp: "2027-01-01T00:00:00Z", source: "audit", action: "measurement", value: 0 };
  try {
    assert.equal((await fetch(`${url}/projects/a/pm/okr`)).status, 401);
    assert.equal((await fetch(`${url}/projects/a/pm/okr`, {
      headers: { cookie: `ch_session=${auth.createSessionToken(stranger.id)}` },
    })).status, 404);
    const empty = await fetch(`${url}/projects/b/pm/okr`, { headers });
    assert.equal(empty.status, 200);
    assert.deepEqual(fs.readdirSync(path.join(root, "b")), []);
    const read = await fetch(`${url}/projects/a/pm/okr`, { headers });
    assert.equal(read.headers.get("cache-control"), "no-store");
    const view = await read.json() as { documents: Array<{ digest: string }> };
    const input = { path: "docs/okr/q1.md", expectedDigest: view.documents[0]!.digest, event };
    const post = (body: unknown) => fetch(`${url}/projects/a/pm/okr/evidence`,
      { method: "POST", headers, body: JSON.stringify(body) });
    assert.equal((await post({ ...input, expectedDigest: "stale" })).status, 409);
    assert.equal((await post({ ...input, event: { ...event, projectId: "b" } })).status, 409);
    assert.equal((await post({ ...input, path: "../outside.md" })).status, 403);
    assert.equal(fs.readFileSync(file, "utf8"), source);
    const saved = await post(input);
    assert.equal(saved.status, 200);
    const result = await saved.json() as { document: { objectives: Array<{ keyResults: Array<{ current: unknown }> }> }; appended: boolean };
    assert.equal(result.appended, true);
    assert.equal(result.document.objectives[0]!.keyResults[0]!.current, 0);
    assert.ok(fs.readFileSync(file, "utf8").startsWith(source));
  } finally {
    for (const id of ["a", "b"]) registry.closeProjectDocumentIndex(user.id, id);
    await new Promise<void>(resolve => server.close(() => resolve()));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* SQLite is open on Windows. */ }
  }
});
