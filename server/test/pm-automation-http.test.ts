import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import express from "express";
import test, { after } from "node:test";
import { listenOnEphemeralPort } from "./ephemeral-port.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-automation-http-"));
process.env.CODEX_HUB_DATA = path.join(root, "data");
const db = await import("../src/db.js");
const auth = await import("../src/auth.js");
const bindings = await import("../src/db/pmBindings.js");
const yaml = await import("../src/pm/projectDefinitionYaml.js");
const { createPmAutomationRouter } = await import("../src/routes/pmAutomation.js");
after(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* Windows SQLite */ } });

test("automation HTTP enforces ownership, durable creation, CAS and legacy zero writes", async () => {
  const userId = "automation-user", projectId = "automation-project", hostId = "host", workspaceId = "workspace";
  const repo = path.join(root, "project"); fs.mkdirSync(repo);
  for (const id of [userId, "foreign"]) db.createUser({ id, username: id, passwordHash: "test", role: "admin" });
  db.insertHost(userId, hostId, { name: "Local", kind: "local", enabled: true });
  db.insertProject(userId, projectId, "Automation");
  db.insertWorkspace({ id: workspaceId, userId, projectId, hostId, cwd: repo, branch: null,
    kind: "checkout", parentWorkspaceId: null });
  db.savePathMapping({ userId, hostId, workspaceId, localRoot: repo, hostRoot: repo, state: "verified",
    platform: process.platform === "win32" ? "win32" : "posix",
    caseSensitivity: process.platform === "win32" ? "insensitive" : "sensitive",
    homePath: os.homedir(), verifiedAt: Date.now(), errorCode: null, error: null });
  bindings.setProjectDefinitionWorkspace(userId, projectId, workspaceId);
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => {
    (req as { cookies?: Record<string, string> }).cookies = {
      ch_session: String(req.headers.cookie ?? "").replace(/^ch_session=/, ""),
    }; next();
  });
  app.use("/api/projects/:id/pm/automation", createPmAutomationRouter());
  const listener = await listenOnEphemeralPort(() => http.createServer(app));
  const request = (action: string, body?: unknown, owner?: string) =>
    fetch(`${listener.url}/api/projects/${projectId}/pm/automation${action}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json",
        ...(owner ? { cookie: `ch_session=${auth.createSessionToken(owner)}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  try {
    assert.equal((await request("")).status, 401);
    assert.equal((await request("", undefined, "foreign")).status, 404);
    const before = db.db.prepare("SELECT total_changes() AS n").get();
    assert.equal((await request("", undefined, userId)).status, 200);
    assert.deepEqual(db.db.prepare("SELECT total_changes() AS n").get(), before);
    assert.deepEqual(fs.readdirSync(repo), []);
    const input = { operationId: "creation_operation_0001", enabled: true, timeZone: "UTC",
      trigger: { kind: "weekly", weekday: 1, hour: 9 } };
    assert.equal((await request("/rules", input, userId)).status, 409);
    fs.mkdirSync(path.join(repo, ".sovrel"));
    fs.writeFileSync(path.join(repo, ".sovrel/project.yaml"), yaml.serializeProjectYaml({
      schemaVersion: 2, projectId, name: "Automation", areas: [], goals: [], scope: null,
      documentPaths: yaml.defaultDocumentPaths(),
    }));
    const response = await request("/rules", input, userId);
    assert.equal(response.status, 200);
    const { rule } = await response.json() as { rule: { id: string; revision: number } };
    assert.equal((await request("/rules", input, userId)).status, 200);
    const state = await (await request("", undefined, userId)).json() as { rules: unknown[] };
    assert.equal(state.rules.length, 1);
    assert.equal((await request("/rules", { ...input, timeZone: "America/New_York" }, userId)).status, 409);
    const update = { id: rule.id, expectedRevision: rule.revision, enabled: false,
      timeZone: input.timeZone, trigger: input.trigger };
    assert.equal((await request("/rules", update, userId)).status, 200);
    assert.equal((await request("/rules", update, userId)).status, 409);
    assert.equal((await request("/rules", { ...input, operationId: "short" }, userId)).status, 400);
    assert.equal((await request("/runs/foreign/preview", {}, userId)).status, 409);
    const reviews = await import("../src/pm/reviews/service.js");
    const period = { startDate: "2026-12-01", endDate: "2026-12-08", timeZone: "UTC" };
    for (let index = 0; index < 260; index++) {
      await reviews.validateProjectReviewCandidate(userId, projectId, period);
      // Let HTTP keep-alive timers and socket close events run between these
      // scheduler-style local checks instead of starving them until the next fetch.
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    const preview = await reviews.previewProjectReview(userId, projectId, period);
    assert.ok(preview.previewId);
    bindings.upsertProjectPmConfig(userId, projectId, { mode: "github", githubRepo: "example/research" });
    assert.equal((await request("/rules", { ...input, operationId: "github_operation_0001" }, userId)).status, 409);
  } finally {
    await new Promise<void>((resolve, reject) => {
      listener.server.close(error => error ? reject(error) : resolve());
      listener.server.closeAllConnections();
    });
  }
});
