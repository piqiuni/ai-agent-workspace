import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-issue178-"));
const dataDir = path.join(tempRoot, "data");
const workspaceDir = path.join(tempRoot, "workspace-rgbd");
const subDir = path.join(workspaceDir, "outputs");
const unindexedCwd = path.join(tempRoot, "session-cwd-only");
const outsideDir = path.join(tempRoot, "outside-secret");
const paseoDir = path.join(tempRoot, "paseo");
const missingDir = path.join(tempRoot, "does-not-exist");

fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(subDir, { recursive: true });
fs.mkdirSync(unindexedCwd, { recursive: true });
fs.mkdirSync(outsideDir, { recursive: true });
fs.mkdirSync(path.join(paseoDir, "projects"), { recursive: true });
fs.mkdirSync(path.join(paseoDir, "agents", "rgbd"), { recursive: true });

const pngBytes = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64",
);
fs.writeFileSync(path.join(workspaceDir, "dual_cam_rgbd_compare.png"), pngBytes);
fs.writeFileSync(path.join(subDir, "sub_compare.png"), pngBytes);
fs.writeFileSync(
  path.join(workspaceDir, "dual_compare_report.json"),
  JSON.stringify({ ok: true, mse: 0.012 }),
);
fs.writeFileSync(path.join(unindexedCwd, "dual_cam_rgbd_compare.png"), pngBytes);
fs.writeFileSync(
  path.join(unindexedCwd, "dual_compare_report.json"),
  JSON.stringify({ sessionOnly: true }),
);
fs.writeFileSync(path.join(outsideDir, "secret.png"), pngBytes);
fs.writeFileSync(path.join(workspaceDir, "installer.exe"), "MZ");
fs.writeFileSync(path.join(workspaceDir, "run.ps1"), "Write-Host hi");
fs.writeFileSync(path.join(workspaceDir, "script.bat"), "@echo off");
fs.symlinkSync(
  outsideDir,
  path.join(workspaceDir, "escape-link"),
  process.platform === "win32" ? "junction" : "dir",
);

process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "issue-178-test-secret";

const dbMod = await import("../src/db.js");
const authMod = await import("../src/auth.js");
const scopeMod = await import("../src/hostPathScope.js");
const taskWsMod = await import("../src/db/taskWorkspaces.js");
const { importLocalPaseoForHost } = await import("../src/sessions/paseoImport.js");
const { setLocalFileLauncherForTest } = await import("../src/localFileActions.js");
const { mediaRouter } = await import("../src/routes/media.js");

const user = dbMod.createUser({
  id: "user-178",
  username: "tester-178",
  passwordHash: authMod.hashPassword("secret-178"),
  role: "admin",
});

const localHost = dbMod.insertHost(user.id, "host-local-178", {
  name: "Local Win",
  kind: "local",
  enabled: true,
});

const sshHost = dbMod.insertHost(user.id, "host-ssh-178", {
  name: "Remote SSH",
  kind: "ssh",
  sshTarget: "dev@example.com",
  enabled: true,
});

const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  const cookies: Record<string, string> = {};
  for (const part of String(req.headers.cookie ?? "").split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0) cookies[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  (req as { cookies?: Record<string, string> }).cookies = cookies;
  next();
});
app.use("/api/hosts", mediaRouter);

const server = await new Promise<import("node:http").Server>((resolve) => {
  const srv = app.listen(0, "127.0.0.1", () => resolve(srv));
});
const addr = server.address() as { port: number };
const baseUrl = `http://127.0.0.1:${addr.port}`;
const cookie = `ch_session=${authMod.createSessionToken(user.id)}`;

async function callJson(pathname: string, body: unknown) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify(body),
  });
  const payload = (await response.json()) as Record<string, unknown>;
  return { status: response.status, body: payload };
}

test.after(() => {
  setLocalFileLauncherForTest(null);
  server.closeAllConnections?.();
  server.close();
  try {
    dbMod.db.close();
  } catch {
    // ignore close error during test teardown
  }
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    // ignore cleanup contention on windows
  }
});

test("ensureLocalWorkspaceMappingVerified auto-verifies existing local directories and ignores missing/remote", () => {
  const existingWs = dbMod.insertWorkspace({
    id: "ws-local-existing-178",
    userId: user.id,
    projectId: null,
    hostId: localHost.id,
    cwd: workspaceDir,
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });
  const verified = scopeMod.ensureLocalWorkspaceMappingVerified(user.id, localHost, existingWs);
  assert.ok(verified);
  assert.equal(verified.state, "verified");
  assert.equal(verified.hostRoot, fs.realpathSync(workspaceDir));
  assert.equal(verified.platform, process.platform === "win32" ? "win32" : "posix");
  assert.equal(
    verified.caseSensitivity,
    process.platform === "win32" ? "insensitive" : "sensitive",
  );

  const missingWs = dbMod.insertWorkspace({
    id: "ws-local-missing-178",
    userId: user.id,
    projectId: null,
    hostId: localHost.id,
    cwd: missingDir,
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });
  assert.equal(scopeMod.ensureLocalWorkspaceMappingVerified(user.id, localHost, missingWs), null);

  const remoteWs = dbMod.insertWorkspace({
    id: "ws-ssh-178",
    userId: user.id,
    projectId: null,
    hostId: sshHost.id,
    cwd: "/srv/remote-repo",
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });
  assert.equal(scopeMod.ensureLocalWorkspaceMappingVerified(user.id, sshHost, remoteWs), null);
});

test("paseoImport and taskWorkspaces auto-verify local PathMapping on import/create", () => {
  const paseoProjectDir = path.join(tempRoot, "paseo-imported-proj");
  fs.mkdirSync(paseoProjectDir, { recursive: true });
  fs.writeFileSync(
    path.join(paseoDir, "projects", "workspaces.json"),
    JSON.stringify([
      {
        workspaceId: "wks_paseo_178",
        cwd: paseoProjectDir,
        displayName: "Paseo Auto Verified",
      },
    ]),
  );

  const summary = importLocalPaseoForHost(user.id, localHost, {
    paseoDir,
    verifyExistsOnDisk: true,
  });
  assert.equal(summary.addedWorkspaces, 1);
  const importedWsId = summary.workspaces[0]!.id;
  const importedMapping = dbMod.getPathMappingForWorkspace(user.id, importedWsId);
  assert.equal(importedMapping?.state, "verified");
  assert.equal(importedMapping?.hostRoot, fs.realpathSync(paseoProjectDir));

  const taskProjectDir = path.join(tempRoot, "task-ws-proj");
  fs.mkdirSync(taskProjectDir, { recursive: true });
  taskWsMod.ensureTaskWorkspacesSchema();
  taskWsMod.createTaskWorkspace({
    userId: user.id,
    hostId: localHost.id,
    projectCwd: taskProjectDir,
    title: "Auto verify task workspace",
  });
  const matchingWs = dbMod
    .listWorkspaces(user.id)
    .find(
      (entry) =>
        entry.hostId === localHost.id &&
        entry.cwd.toLowerCase() === fs.realpathSync(taskProjectDir).toLowerCase(),
    );
  assert.ok(matchingWs);
  assert.equal(dbMod.getPathMappingForWorkspace(user.id, matchingWs.id)?.state, "verified");
});

test("POST /media/mount mounts unverified workspace, cwd-only relative/absolute .png & .json, and blocks traversal/symlinks", async () => {
  // Delete PathMapping to simulate pre-0.1.62 unverified local workspace
  dbMod.deletePathMappingsForHost(user.id, localHost.id);
  assert.equal(dbMod.getPathMappingForWorkspace(user.id, "ws-local-existing-178"), null);

  // 1. Passing workspaceId auto-verifies local workspace and mounts relative + absolute files
  const relPng = await callJson(`/api/hosts/${localHost.id}/media/mount`, {
    workspaceId: "ws-local-existing-178",
    path: "dual_cam_rgbd_compare.png",
    cwd: workspaceDir,
  });
  assert.equal(relPng.status, 200);
  assert.equal(relPng.body.kind, "image");
  assert.equal(relPng.body.bytes, pngBytes.byteLength);
  assert.equal("path" in relPng.body, false);
  assert.equal(dbMod.getPathMappingForWorkspace(user.id, "ws-local-existing-178")?.state, "verified");

  const absJson = await callJson(`/api/hosts/${localHost.id}/media/mount`, {
    workspaceId: "ws-local-existing-178",
    path: path.join(workspaceDir, "dual_compare_report.json"),
  });
  assert.equal(absJson.status, 200);
  assert.equal(absJson.body.kind, "file");
  const jsonRead = await fetch(`${baseUrl}/api/hosts/${localHost.id}/file?media=${absJson.body.media}`, {
    headers: { cookie },
  });
  assert.equal(jsonRead.status, 200);
  const jsonBody = (await jsonRead.json()) as { text: string };
  assert.match(jsonBody.text, /"mse":0\.012/);

  // Download query parameter forces Content-Disposition: attachment
  const dlRes = await fetch(
    `${baseUrl}/api/hosts/${localHost.id}/media?media=${relPng.body.media}&download=1`,
    { headers: { cookie } },
  );
  assert.equal(dlRes.status, 200);
  assert.match(dlRes.headers.get("content-disposition") ?? "", /^attachment;/);
  const dlBytes = new Uint8Array(await dlRes.arrayBuffer());
  assert.equal(dlBytes.byteLength, pngBytes.byteLength);

  // 2. Subdirectory cwd resolves relative filenames within cwd
  const subMount = await callJson(`/api/hosts/${localHost.id}/media/mount`, {
    workspaceId: "ws-local-existing-178",
    cwd: subDir,
    path: "sub_compare.png",
  });
  assert.equal(subMount.status, 200);
  assert.equal(subMount.body.name, "sub_compare.png");

  // 3. Unindexed local cwd (no workspaceId) auto-registers & mounts safely
  const cwdOnlyMount = await callJson(`/api/hosts/${localHost.id}/media/mount`, {
    cwd: unindexedCwd,
    path: "dual_compare_report.json",
  });
  assert.equal(cwdOnlyMount.status, 200);
  assert.equal(cwdOnlyMount.body.kind, "file");

  // 4. Traversal (..) and symlink escape MUST be rejected with 403 path_outside_scope
  const traversal = await callJson(`/api/hosts/${localHost.id}/media/mount`, {
    cwd: unindexedCwd,
    path: "../outside-secret/secret.png",
  });
  assert.equal(traversal.status, 403);
  assert.equal(traversal.body.code, "path_outside_scope");

  const symlinkEscape = await callJson(`/api/hosts/${localHost.id}/media/mount`, {
    workspaceId: "ws-local-existing-178",
    path: "escape-link/secret.png",
  });
  assert.equal(symlinkEscape.status, 403);
  assert.equal(symlinkEscape.body.code, "path_outside_scope");

  // 5. Remote host unverified cwd still returns 409 path_unverified
  const remoteUnverified = await callJson(`/api/hosts/${sshHost.id}/media/mount`, {
    workspaceId: "ws-ssh-178",
    path: "a.png",
  });
  assert.equal(remoteUnverified.status, 409);
  assert.equal(remoteUnverified.body.code, "path_unverified");
});

test("POST /files/reveal and /files/open-default validate local scope and block dangerous executable extensions", async () => {
  const launched: Array<{ kind: string; realPath: string }> = [];
  setLocalFileLauncherForTest((kind, realPath) => {
    launched.push({ kind, realPath });
  });

  const revealOk = await callJson(`/api/hosts/${localHost.id}/files/reveal`, {
    workspaceId: "ws-local-existing-178",
    path: "dual_cam_rgbd_compare.png",
  });
  assert.equal(revealOk.status, 200);
  assert.equal(launched.length, 1);
  assert.equal(launched[0]!.kind, "reveal");
  assert.equal(launched[0]!.realPath, fs.realpathSync(path.join(workspaceDir, "dual_cam_rgbd_compare.png")));

  const openOk = await callJson(`/api/hosts/${localHost.id}/files/open-default`, {
    workspaceId: "ws-local-existing-178",
    path: "dual_compare_report.json",
  });
  assert.equal(openOk.status, 200);
  assert.equal(launched.length, 2);
  assert.equal(launched[1]!.kind, "open-default");

  // Dangerous executable suffixes MUST return 403 and never invoke launcher
  for (const badFile of ["installer.exe", "run.ps1", "script.bat"]) {
    const blocked = await callJson(`/api/hosts/${localHost.id}/files/open-default`, {
      workspaceId: "ws-local-existing-178",
      path: badFile,
    });
    assert.equal(blocked.status, 403, `${badFile} must be rejected with 403`);
    assert.equal(blocked.body.code, "forbidden_file_type");
  }
  assert.equal(launched.length, 2);

  // Remote host and traversal must be rejected
  const remoteReveal = await callJson(`/api/hosts/${sshHost.id}/files/reveal`, {
    workspaceId: "ws-ssh-178",
    path: "a.png",
  });
  assert.equal(remoteReveal.status, 409);
  assert.equal(remoteReveal.body.code, "platform_unsupported");

  const escapeReveal = await callJson(`/api/hosts/${localHost.id}/files/reveal`, {
    workspaceId: "ws-local-existing-178",
    path: "../outside-secret/secret.png",
  });
  assert.equal(escapeReveal.status, 403);
  assert.equal(escapeReveal.body.code, "path_outside_scope");
});
