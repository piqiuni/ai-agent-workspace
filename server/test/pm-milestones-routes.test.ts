import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import express from "express";
import test, { after } from "node:test";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "milestone-routes-"));
process.env.CODEX_HUB_DATA = path.join(root, "data");
const { createPmMilestonesRouter } = await import("../src/routes/pmMilestones.js");
const { createSessionToken } = await import("../src/auth.js");
const { createUser, insertProject } = await import("../src/db.js");
const { upsertProjectPmConfig } = await import("../src/db/pmBindings.js");
const user = createUser({ id: "milestone-user", username: "milestone_user", passwordHash: "unused", role: "admin" });
insertProject(user.id, "github-project", "GitHub project");
upsertProjectPmConfig(user.id, "github-project", { mode: "github", githubRepo: "owner/repo" });
const app = express();
app.use((req, _res, next) => {
  (req as typeof req & { cookies: Record<string, string> }).cookies =
    { ch_session: req.header("x-test-session") ?? "" };
  next();
});
app.use("/projects/:id/pm", createPmMilestonesRouter());
const server = http.createServer(app);
await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
const address = server.address() as { port: number };
const base = `http://127.0.0.1:${address.port}`;
after(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* Windows DB locks */ }
});
const headers = { "x-test-session": createSessionToken(user.id) };

test("milestone route requires authentication before source access", async () => {
  const response = await fetch(`${base}/projects/github-project/pm/milestones`);
  assert.equal(response.status, 401);
});
test("milestone route rejects invalid zones and reports unavailable GitHub source explicitly", async () => {
  const badZone = await fetch(`${base}/projects/github-project/pm/milestones?timeZone=Bad%2FZone`, { headers });
  assert.equal(badZone.status, 400);
  const unavailable = await fetch(`${base}/projects/github-project/pm/milestones`, { headers });
  assert.equal(unavailable.status, 409);
  assert.equal((await unavailable.json()).error.code, "config_source_ambiguous");
  const missing = await fetch(`${base}/projects/missing/pm/milestones`, { headers });
  assert.equal(missing.status, 404);
});
