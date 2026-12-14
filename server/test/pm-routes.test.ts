import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import express from "express";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-pm-routes-test-"));
const dataDir = path.join(tempRoot, "data");
const repoDir = path.join(tempRoot, "repo");
fs.mkdirSync(repoDir, { recursive: true });
process.env.CODEX_HUB_DATA = dataDir;

const dbMod = await import("../src/db.js");
const authMod = await import("../src/auth.js");
const { createPmRouter } = await import("../src/routes/pm.js");

after(() => {
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    /* ignore cleanup on Windows locks */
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

  const router = createPmRouter({
    ghRunner: async (args) => {
      if (args[0] === "--version") return { stdout: "gh version 2.95.0\n", stderr: "", exitCode: 0 };
      if (args[0] === "auth") {
        return {
          stdout: "Logged in to github.com account alice\n  Token scopes: 'repo', 'project'",
          stderr: "",
          exitCode: 0,
        };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    },
    createWorktree: async (cwd, options) => {
      const worktreePath = path.join(tempRoot, "wt-001");
      fs.mkdirSync(worktreePath, { recursive: true });
      return {
        repoRoot: cwd,
        branch: options.branchName || "feat/issue-md-001",
        baseBranch: options.baseBranch || "main",
        baseCommit: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
        worktreePath,
      };
    },
  });
  app.use("/api/projects/:id/pm", router);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test("HTTP /api/projects/:id/pm enforces auth, IDOR, bootstrap, CRUD, wave check, intake, and start-work coupling", async () => {
  const u1 = dbMod.createUser({
    id: "u-pm-http-1",
    username: "pm_http_alice",
    passwordHash: authMod.hashPassword("pw-123456"),
    role: "admin",
  });
  const u2 = dbMod.createUser({
    id: "u-pm-http-2",
    username: "pm_http_bob",
    passwordHash: authMod.hashPassword("pw-123456"),
    role: "member",
  });

  dbMod.insertHost(u1.id, "local", { name: "Local", kind: "local", enabled: true });
  dbMod.insertProject(u1.id, "proj-http", "PM HTTP Project");
  dbMod.insertWorkspace({
    id: "ws-http",
    userId: u1.id,
    projectId: "proj-http",
    hostId: "local",
    cwd: repoDir,
    branch: "main",
    kind: "checkout",
    parentWorkspaceId: null,
  });
  dbMod.savePathMapping({
    userId: u1.id,
    hostId: "local",
    workspaceId: "ws-http",
    localRoot: repoDir,
    hostRoot: repoDir,
    state: "verified",
    platform: process.platform === "win32" ? "win32" : "posix",
    caseSensitivity: process.platform === "win32" ? "insensitive" : "sensitive",
    homePath: os.homedir(),
    verifiedAt: Date.now(),
    errorCode: null,
    error: null,
  });

  const cookie1 = `ch_session=${authMod.createSessionToken(u1.id)}`;
  const cookie2 = `ch_session=${authMod.createSessionToken(u2.id)}`;
  const srv = await startServer();

  try {
    // 1. Auth & cross-user IDOR isolation
    const unauth = await fetch(`${srv.baseUrl}/api/projects/proj-http/pm/config`);
    assert.equal(unauth.status, 401);

    const idor = await fetch(`${srv.baseUrl}/api/projects/proj-http/pm/config`, {
      headers: { cookie: cookie2 },
    });
    assert.equal(idor.status, 404);

    const unbound = await fetch(`${srv.baseUrl}/api/projects/proj-http/pm/capabilities`, {
      headers: { cookie: cookie1 },
    });
    assert.equal(unbound.status, 409);
    const sourcePreview = await fetch(`${srv.baseUrl}/api/projects/proj-http/pm/definition/source/preview`, {
      method: "POST",
      headers: { cookie: cookie1, "content-type": "application/json" },
      body: JSON.stringify({ workspaceId: "ws-http" }),
    });
    assert.equal(sourcePreview.status, 200);
    const preview = await sourcePreview.json() as { previewDigest: string };
    const sourceConfirm = await fetch(`${srv.baseUrl}/api/projects/proj-http/pm/definition/source/confirm`, {
      method: "POST",
      headers: { cookie: cookie1, "content-type": "application/json" },
      body: JSON.stringify({ workspaceId: "ws-http", previewDigest: preview.previewDigest }),
    });
    assert.equal(sourceConfirm.status, 200);
    const initPreview = await fetch(`${srv.baseUrl}/api/projects/proj-http/pm/definition/init/preview`, {
      method: "POST",
      headers: { cookie: cookie1, "content-type": "application/json" },
      body: JSON.stringify({ scope: "HTTP project" }),
    });
    assert.equal(initPreview.status, 200);
    const initialization = await initPreview.json() as { previewDigest: string };
    assert.equal(fs.existsSync(path.join(repoDir, ".sovrel/project.yaml")), false);
    const staleInit = await fetch(`${srv.baseUrl}/api/projects/proj-http/pm/definition/init/confirm`, {
      method: "POST",
      headers: { cookie: cookie1, "content-type": "application/json" },
      body: JSON.stringify({ scope: "HTTP project", previewDigest: "stale" }),
    });
    assert.equal(staleInit.status, 409);
    const initConfirm = await fetch(`${srv.baseUrl}/api/projects/proj-http/pm/definition/init/confirm`, {
      method: "POST",
      headers: { cookie: cookie1, "content-type": "application/json" },
      body: JSON.stringify({ scope: "HTTP project", previewDigest: initialization.previewDigest }),
    });
    assert.equal(initConfirm.status, 200);
    assert.equal(fs.existsSync(path.join(repoDir, ".sovrel/project.yaml")), true);

    // 2. Capabilities + bootstrap + skills sync
    const capRes = await fetch(`${srv.baseUrl}/api/projects/proj-http/pm/capabilities`, {
      headers: { cookie: cookie1 },
    });
    assert.equal(capRes.status, 200);
    const capBody = (await capRes.json()) as { capabilities: { markdown: { available: boolean }; github: { supportsSubIssues: boolean } } };
    assert.equal(capBody.capabilities.markdown.available, true);
    assert.equal(capBody.capabilities.github.supportsSubIssues, true);

    const bootRes = await fetch(`${srv.baseUrl}/api/projects/proj-http/pm/bootstrap`, {
      method: "POST",
      headers: { cookie: cookie1, "content-type": "application/json" },
      body: JSON.stringify({ dryRun: false }),
    });
    assert.equal(bootRes.status, 200);

    const skillRes = await fetch(`${srv.baseUrl}/api/projects/proj-http/pm/skills/sync`, {
      method: "POST",
      headers: { cookie: cookie1, "content-type": "application/json" },
      body: JSON.stringify({ targets: ["agents"] }),
    });
    assert.equal(skillRes.status, 200);

    // 3. Intake binding & creation of overlapping cards
    const intakeRes = await fetch(`${srv.baseUrl}/api/projects/proj-http/pm/intake`, {
      method: "POST",
      headers: { cookie: cookie1, "content-type": "application/json" },
      body: JSON.stringify({ initialNotes: "Build billing widget", provider: "codex" }),
    });
    assert.equal(intakeRes.status, 201);
    const intakeData = (await intakeRes.json()) as { binding: { id: string }; intakePrompt: string };
    assert.match(intakeData.intakePrompt, /sovrel-pm-plan/);

    const item1Res = await fetch(`${srv.baseUrl}/api/projects/proj-http/pm/items`, {
      method: "POST",
      headers: { cookie: cookie1, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Build PM routes",
        phase: "M1",
        status: "ready",
        priority: "p0",
        ownerFiles: ["server/src/routes/pm.ts"],
        dod: [{ text: "Pass HTTP test", checked: false }],
        intakeBindingId: intakeData.binding.id,
      }),
    });
    assert.equal(item1Res.status, 201);

    await fetch(`${srv.baseUrl}/api/projects/proj-http/pm/items`, {
      method: "POST",
      headers: { cookie: cookie1, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Touch routes dir too",
        phase: "M1",
        status: "ready",
        priority: "p1",
        ownerFiles: ["server/src/routes/**"],
      }),
    });

    // 4. Wave-check detects ownerFiles conflict & docs fence rejects traversal
    const waveRes = await fetch(`${srv.baseUrl}/api/projects/proj-http/pm/wave-check`, {
      method: "POST",
      headers: { cookie: cookie1, "content-type": "application/json" },
      body: JSON.stringify({ refs: ["MD-001", "MD-002"] }),
    });
    assert.equal(waveRes.status, 200);
    const waveData = (await waveRes.json()) as { conflicts: Array<{ leftRef: string; rightRef: string }> };
    assert.equal(waveData.conflicts.length, 1);

    const evilDoc = await fetch(
      `${srv.baseUrl}/api/projects/proj-http/pm/docs/content?path=${encodeURIComponent("../../secret.md")}`,
      { headers: { cookie: cookie1 } },
    );
    assert.equal(evilDoc.status, 403);

    // 5. Start-work in worktree mode creates TaskWorkspace + WorkItemBinding + returns composerDraft
    const startRes = await fetch(`${srv.baseUrl}/api/projects/proj-http/pm/items/MD-001/start-work`, {
      method: "POST",
      headers: { cookie: cookie1, "content-type": "application/json" },
      body: JSON.stringify({ mode: "worktree", provider: "codex" }),
    });
    assert.equal(startRes.status, 201);
    const startData = (await startRes.json()) as {
      binding: { role: string; branch: string | null };
      taskWorkspace: { id: string; worktreePath: string | null };
      conflicts: unknown[];
      composerDraft: string;
    };
    assert.equal(startData.binding.role, "worktree");
    assert.match(startData.binding.branch ?? "", /feat\/issue-md-001/);
    assert.ok(startData.taskWorkspace.worktreePath?.includes("wt-001"));
    assert.equal(startData.conflicts.length, 1);
    assert.match(startData.composerDraft, /MD-001: Build PM routes/);

    // 6. DoD toggle, comment receipt, and board enrichment
    const patchRes = await fetch(`${srv.baseUrl}/api/projects/proj-http/pm/items/MD-001`, {
      method: "PATCH",
      headers: { cookie: cookie1, "content-type": "application/json" },
      body: JSON.stringify({ status: "review", dodIndex: 0, dodChecked: true }),
    });
    assert.equal(patchRes.status, 200);

    const commentRes = await fetch(`${srv.baseUrl}/api/projects/proj-http/pm/items/MD-001/comments`, {
      method: "POST",
      headers: { cookie: cookie1, "content-type": "application/json" },
      body: JSON.stringify({ comment: "CI passed cleanly." }),
    });
    assert.equal(commentRes.status, 201);

    const boardRes = await fetch(`${srv.baseUrl}/api/projects/proj-http/pm/board`, {
      headers: { cookie: cookie1 },
    });
    assert.equal(boardRes.status, 200);
    const board = (await boardRes.json()) as { items: Array<{ ref: string; status: string; bindings?: unknown[]; dod: Array<{ checked: boolean }> }> };
    const md1 = board.items.find((i) => i.ref === "MD-001");
    assert.equal(md1?.status, "review");
    assert.equal(md1?.dod[0]?.checked, true);
    assert.equal(md1?.bindings?.length, 2); // intake + worktree
  } finally {
    await srv.close();
  }
});
