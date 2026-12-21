import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { once } from "node:events";
import { prepareServerDist } from "./dist-fixture.ts";

const distDir = prepareServerDist();
const repo = path.resolve(import.meta.dirname, "..", "..");

async function freePort(): Promise<number> {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const port = 24_000 + Math.floor(Math.random() * 4_000);
    const probe = createServer();
    probe.listen(port, "127.0.0.1");
    const settled = await Promise.race([
      once(probe, "listening").then(() => true),
      once(probe, "error").then(() => false),
    ]);
    if (!settled) {
      probe.close();
      continue;
    }
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    return port;
  }
  throw new Error("could not allocate a project import fixture port");
}

test("project import is transactional, reuses ungrouped workspaces, and rejects conflicts", async (t) => {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = path.join(os.tmpdir(), `codex-hub-project-import-${crypto.randomUUID()}`);
  fs.mkdirSync(dataDir, { recursive: true });
  const username = "project-import-admin";
  const password = "project-import-admin-password";
  const child = spawn(process.execPath, [path.join(distDir, "index.js")], {
    cwd: repo,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      CODEX_HUB_DATA: dataDir,
      CODEX_HUB_ADMIN_USER: username,
      CODEX_HUB_ADMIN_PASSWORD: password,
      CODEX_HUB_CLAUDE_BIN: "",
      CODEX_HUB_AGY_BIN: "",
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let diagnostics = "";
  child.stdout.on("data", (chunk: Buffer) => {
    diagnostics = (diagnostics + chunk.toString("utf8")).slice(-2_000);
  });
  child.stderr.on("data", (chunk: Buffer) => {
    diagnostics = (diagnostics + chunk.toString("utf8")).slice(-2_000);
  });

  t.after(async () => {
    if (child.exitCode === null) {
      child.stdin.write("shutdown\n");
      let timer: ReturnType<typeof setTimeout>;
      await Promise.race([
        once(child, "exit"),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 3_000);
        }),
      ]);
      clearTimeout(timer!);
    }
    if (child.exitCode === null) {
      child.kill();
      await once(child, "exit");
    }
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* Windows can keep the sqlite handle briefly after shutdown */
    }
  });

  for (let attempt = 0; attempt < 300; attempt += 1) {
    try {
      if ((await fetch(`${base}/api/health`)).ok) break;
    } catch {
      /* not up yet */
    }
    if (attempt === 299) throw new Error(`server did not start: ${diagnostics}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  async function call(cookie: string | null, pathname: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    if (cookie) headers.set("cookie", cookie);
    if (init.body) headers.set("content-type", "application/json");
    const response = await fetch(`${base}${pathname}`, { ...init, headers });
    const session = (response.headers.getSetCookie?.() ?? [])
      .find((entry) => entry.startsWith("ch_session="));
    const text = await response.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      /* keep text */
    }
    return {
      status: response.status,
      body,
      cookie: session?.split(";")[0] ?? null,
    };
  }

  const login = await call(null, "/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ username, password }),
  });
  assert.equal(login.status, 200);
  assert.ok(login.cookie);
  const admin = login.cookie!;

  const createHost = async (name: string, enabled = true) => {
    const result = await call(admin, "/api/hosts", {
      method: "POST",
      body: JSON.stringify({
        name,
        kind: "ws",
        wsUrl: "ws://127.0.0.1:9",
        enabled,
      }),
    });
    assert.equal(result.status, 200);
    return (result.body as { host: { id: string } }).host.id;
  };
  const hostA = await createHost("Import host A");
  const hostB = await createHost("Import host B");
  const disabledHost = await createHost("Disabled import host", false);

  const existingProject = await call(admin, "/api/projects", {
    method: "POST",
    body: JSON.stringify({ name: "Existing project" }),
  });
  assert.equal(existingProject.status, 201);
  const existingProjectId = (existingProject.body as { project: { id: string } }).project.id;

  const takenWorkspace = await call(admin, "/api/workspaces", {
    method: "POST",
    body: JSON.stringify({
      projectId: existingProjectId,
      hostId: hostA,
      cwd: "/work/taken",
    }),
  });
  assert.equal(takenWorkspace.status, 201);

  const ungrouped = await call(admin, "/api/workspaces", {
    method: "POST",
    body: JSON.stringify({ hostId: hostA, cwd: "/work/shared" }),
  });
  assert.equal(ungrouped.status, 201);
  const ungroupedId = (ungrouped.body as { workspace: { id: string } }).workspace.id;
  const duplicateVariant = await call(admin, "/api/workspaces", {
    method: "POST",
    body: JSON.stringify({ hostId: hostA, cwd: "/work//shared/" }),
  });
  assert.equal(duplicateVariant.status, 409);
  assert.equal((duplicateVariant.body as { code: string }).code, "conflict");

  const imported = await call(admin, "/api/projects/import", {
    method: "POST",
    body: JSON.stringify({
      targetProjectId: null,
      name: "Imported suite",
      workspaces: [
        { hostId: hostA, cwd: "/work/shared", nativeProjectId: "native-shared" },
        { hostId: hostA, cwd: "/work//shared/", nativeProjectId: "native-shared-variant" },
        { hostId: hostA, cwd: "/work/new", nativeProjectId: "native-new" },
      ],
    }),
  });
  assert.equal(imported.status, 201);
  const importedBody = imported.body as {
    project: { id: string; name: string };
    workspaces: Array<{ id: string; projectId: string | null; hostId: string; cwd: string }>;
    reusedWorkspaceIds: string[];
    conflicts: unknown[];
  };
  assert.equal(importedBody.project.name, "Imported suite");
  assert.deepEqual(importedBody.reusedWorkspaceIds, [ungroupedId]);
  assert.deepEqual(importedBody.conflicts, []);
  assert.equal(importedBody.workspaces.length, 2);
  assert.ok(importedBody.workspaces.every((workspace) => workspace.projectId === importedBody.project.id));

  const listed = await call(admin, "/api/projects");
  assert.equal(listed.status, 200);
  const importedProject = (listed.body as {
    projects: Array<{ id: string; name: string; workspaces: Array<{ id: string }> }>;
  }).projects.find((project) => project.id === importedBody.project.id);
  assert.equal(importedProject?.workspaces.length, 2);

  const conflict = await call(admin, "/api/projects/import", {
    method: "POST",
    body: JSON.stringify({
      targetProjectId: null,
      name: "Should not exist",
      workspaces: [
        { hostId: hostA, cwd: "/work/taken" },
        { hostId: hostA, cwd: "/work/atomic" },
      ],
    }),
  });
  assert.equal(conflict.status, 409);
  const conflictBody = conflict.body as {
    code: string;
    conflicts: Array<{ projectId: string; cwd: string; reason: string }>;
  };
  assert.equal(conflictBody.code, "conflict");
  assert.equal(conflictBody.conflicts[0]?.projectId, existingProjectId);
  assert.equal(conflictBody.conflicts[0]?.cwd, "/work/taken");
  const afterConflict = await call(admin, "/api/workspaces");
  assert.equal(
    (afterConflict.body as { workspaces: Array<{ cwd: string }> }).workspaces.some(
      (workspace) => workspace.cwd === "/work/atomic",
    ),
    false,
    "conflict must roll back every sibling workspace",
  );

  const joined = await call(admin, "/api/projects/import", {
    method: "POST",
    body: JSON.stringify({
      targetProjectId: existingProjectId,
      workspaces: [{ hostId: hostB, cwd: "/work/second" }],
    }),
  });
  assert.equal(joined.status, 201);
  assert.equal(
    (joined.body as { project: { id: string } }).project.id,
    existingProjectId,
  );

  const invalidRelative = await call(admin, "/api/projects/import", {
    method: "POST",
    body: JSON.stringify({ targetProjectId: null, workspaces: [{ hostId: hostA, cwd: "relative/path" }] }),
  });
  assert.equal(invalidRelative.status, 400);
  assert.equal((invalidRelative.body as { code: string }).code, "validation_failed");

  for (const cwd of ["/", "/home/tester", "C:\\Users\\tester"]) {
    const broad = await call(admin, "/api/projects/import", {
      method: "POST",
      body: JSON.stringify({ targetProjectId: null, workspaces: [{ hostId: hostA, cwd }] }),
    });
    assert.equal(broad.status, 400, `${cwd} is a broad root`);
  }

  const disabled = await call(admin, "/api/projects/import", {
    method: "POST",
    body: JSON.stringify({ targetProjectId: null, workspaces: [{ hostId: disabledHost, cwd: "/work/disabled" }] }),
  });
  assert.equal(disabled.status, 409);
  assert.equal((disabled.body as { kind?: string }).kind, "disabled");

  const missingHost = await call(admin, "/api/projects/import", {
    method: "POST",
    body: JSON.stringify({ targetProjectId: null, workspaces: [{ hostId: "missing", cwd: "/work/x" }] }),
  });
  assert.equal(missingHost.status, 404);

  const missingProject = await call(admin, "/api/projects/import", {
    method: "POST",
    body: JSON.stringify({
      targetProjectId: "missing",
      workspaces: [{ hostId: hostA, cwd: "/work/missing-project" }],
    }),
  });
  assert.equal(missingProject.status, 404);

  const memberName = "project-import-member";
  const memberPassword = "project-import-member-password";
  const createdMember = await call(admin, "/api/users", {
    method: "POST",
    body: JSON.stringify({ username: memberName, password: memberPassword, role: "member" }),
  });
  assert.equal(createdMember.status, 200);
  const memberLogin = await call(null, "/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ username: memberName, password: memberPassword }),
  });
  assert.equal(memberLogin.status, 200);
  const member = memberLogin.cookie!;

  const memberHost = await call(member, "/api/hosts", {
    method: "POST",
    body: JSON.stringify({ name: "Member host", kind: "ws", wsUrl: "ws://127.0.0.1:9" }),
  });
  assert.equal(memberHost.status, 200);
  const memberHostId = (memberHost.body as { host: { id: string } }).host.id;
  const crossUser = await call(member, "/api/projects/import", {
    method: "POST",
    body: JSON.stringify({
      targetProjectId: existingProjectId,
      workspaces: [{ hostId: memberHostId, cwd: "/work/member" }],
    }),
  });
  assert.equal(crossUser.status, 404);
  const crossHost = await call(member, "/api/projects/import", {
    method: "POST",
    body: JSON.stringify({ targetProjectId: null, workspaces: [{ hostId: hostA, cwd: "/work/foreign" }] }),
  });
  assert.equal(crossHost.status, 404);
});
