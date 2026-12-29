import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import express from "express";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-issue-655-"));
process.env.CODEX_HUB_DATA = path.join(tempRoot, "data");

const dbMod = await import("../src/db.js");
const pmBindings = await import("../src/db/pmBindings.js");
const authMod = await import("../src/auth.js");
const { createPmRouter } = await import("../src/routes/pm.js");
const { createAdapterForContext, PmUnconfiguredError } = await import("../src/pm/workspaceCoupling.js");

after(() => {
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    /* ignore Windows cleanup locks */
  }
});

async function startServer() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const cookieHeader = String(req.headers.cookie ?? "");
    const cookies: Record<string, string> = {};
    for (const part of cookieHeader.split(";")) {
      const idx = part.indexOf("=");
      if (idx > 0) {
        cookies[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
      }
    }
    (req as { cookies?: Record<string, string> }).cookies = cookies;
    next();
  });
  app.use("/api/projects/:id/pm", createPmRouter());
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test("createAdapterForContext throws structured PmUnconfiguredError for missing workspace and githubRepo", () => {
  assert.throws(
    () =>
      createAdapterForContext({
        project: { id: "p-md", name: "MD Project" } as never,
        config: { mode: "markdown", githubRepo: null } as never,
        definition: null,
        workspace: null,
        host: null,
        localRoot: null,
        workspaceRoot: null,
      }),
    (err: unknown) =>
      err instanceof PmUnconfiguredError &&
      err.status === 400 &&
      err.code === "workspace_not_configured" &&
      err.details.missing === "localRoot",
  );

  assert.throws(
    () =>
      createAdapterForContext({
        project: { id: "p-gh", name: "GH Project" } as never,
        config: { mode: "github", githubRepo: null } as never,
        definition: null,
        workspace: null,
        host: null,
        localRoot: null,
        workspaceRoot: null,
      }),
    (err: unknown) =>
      err instanceof PmUnconfiguredError &&
      err.status === 400 &&
      err.code === "github_repo_not_configured" &&
      err.details.missing === "githubRepo",
  );
});

test("PM routes return structured workspace_not_configured and github_repo_not_configured codes", async () => {
  const user = dbMod.createUser({
    id: "u-655-1",
    username: "pm_655_user",
    passwordHash: authMod.hashPassword("pw-123456"),
    role: "admin",
  });
  dbMod.insertProject(user.id, "proj-no-ws", "No Workspace Project");
  dbMod.insertProject(user.id, "proj-no-gh", "No GitHub Repo Project");
  pmBindings.upsertProjectPmConfig(user.id, "proj-no-gh", {
    mode: "github",
    githubRepo: null,
    syncGitHubBoard: true,
  });

  const cookie = `ch_session=${authMod.createSessionToken(user.id)}`;
  const srv = await startServer();

  try {
    const noWsRes = await fetch(`${srv.baseUrl}/api/projects/proj-no-ws/pm/board`, {
      headers: { cookie },
    });
    assert.equal(noWsRes.status, 409);
    const noWsBody = (await noWsRes.json()) as {
      error: { code: string; message: string; details?: { requiresWorkspaceSelection?: boolean } };
    };
    assert.equal(noWsBody.error.code, "config_source_ambiguous");
    assert.equal(noWsBody.error.details?.requiresWorkspaceSelection, true);
    assert.match(noWsBody.error.message, /definitionWorkspaceId is required/);

    const noGhRes = await fetch(`${srv.baseUrl}/api/projects/proj-no-gh/pm/board`, {
      headers: { cookie },
    });
    assert.equal(noGhRes.status, 400);
    const noGhBody = (await noGhRes.json()) as { error: { code: string; message: string; details?: { missing?: string } } };
    assert.equal(noGhBody.error.code, "github_repo_not_configured");
    assert.equal(noGhBody.error.details?.missing, "githubRepo");
    assert.match(noGhBody.error.message, /Configure githubRepo/);

    const bootRes = await fetch(`${srv.baseUrl}/api/projects/proj-no-ws/pm/bootstrap`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ dryRun: true }),
    });
    assert.equal(bootRes.status, 409);
    const bootBody = (await bootRes.json()) as { error: { code: string } };
    assert.equal(bootBody.error.code, "config_source_ambiguous");
  } finally {
    await srv.close();
  }
});
