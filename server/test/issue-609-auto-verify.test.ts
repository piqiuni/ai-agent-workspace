import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { listenOnEphemeralPort } from "./ephemeral-port.js";
import type { RemoteAsyncResult } from "../src/rpc/host-connection.js";

const tempBase = await realpath(os.tmpdir());
const temp = await mkdtemp(path.join(tempBase, "issue-609-auto-verify-"));
const dataDir = path.join(temp, "data");
fs.mkdirSync(dataDir, { recursive: true });
process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "issue-609-test-secret";

const {
  createUser,
  getPathMappingForWorkspace,
  insertHost,
  insertWorkspace,
} = await import("../src/db.js");
const { createSessionToken, hashPassword } = await import("../src/auth.js");
const { sessionListRouter } = await import("../src/routes/sessions/list.js");
const { WorkspaceScopeError, resolveScopedHostPath } = await import(
  "../src/hostPathScope.js"
);
const {
  autoVerifyWorkspaceOnRegister,
  clearHostReachableForTest,
  ensureVerifiedWorkspaceScope,
  ensureVerifiedWorkspaceScopeForCwd,
  isHostOnlineForAutoVerify,
  noteHostReachable,
  verifyWorkspacePath,
  WorkspaceVerifyError,
} = await import("../src/workspaceAutoVerify.js");
const { resolveShellTerminalCwd } = await import("../src/terminalShellScope.js");
const { authorizedTerminalCwd } = await import("../src/codexTerminal/cwd.js");

test.after(async () => {
  clearHostReachableForTest();
  try {
    await rm(temp, { recursive: true, force: true });
  } catch {
    /* SQLite handle cleanup on Windows */
  }
});

let seq = 0;
function makeUser(label: string): string {
  seq += 1;
  const id = `issue-609-user-${label}-${seq}`;
  createUser({
    id,
    username: `${id}-name`,
    passwordHash: "unused",
    role: "admin",
  });
  return id;
}

function sshOk(root: string, home = "/home/dev"): RemoteAsyncResult {
  return {
    ok: true,
    code: 0,
    stdout: `root=${root}\nplatform=Linux\nhome=${home}\n`,
    stderr: "",
    timedOut: false,
  };
}

test("Issue #609 local workspace creation auto-verifies existing dir immediately and records failure for missing dir", async () => {
  const userId = makeUser("local-register");
  const localHost = insertHost(userId, "host-local-609", {
    name: "Local 609",
    kind: "local",
  });

  const existingDir = path.join(temp, "local-existing-repo");
  fs.mkdirSync(existingDir, { recursive: true });
  const wsOk = insertWorkspace({
    id: "ws-local-ok-609",
    userId,
    projectId: null,
    hostId: localHost.id,
    cwd: existingDir,
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });

  await autoVerifyWorkspaceOnRegister(userId, localHost, wsOk);
  const okMapping = getPathMappingForWorkspace(userId, wsOk.id);
  assert.equal(okMapping?.state, "verified");
  assert.equal(okMapping?.hostRoot, fs.realpathSync(existingDir));
  assert.equal(okMapping?.localRoot, fs.realpathSync(existingDir));

  const missingDir = path.join(temp, "local-missing-repo");
  const wsMissing = insertWorkspace({
    id: "ws-local-missing-609",
    userId,
    projectId: null,
    hostId: localHost.id,
    cwd: missingDir,
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });
  await autoVerifyWorkspaceOnRegister(userId, localHost, wsMissing);
  const missingMapping = getPathMappingForWorkspace(userId, wsMissing.id);
  assert.equal(missingMapping?.state, "failed");
  assert.equal(missingMapping?.errorCode, "path_unverified");
});

test("Issue #609 online SSH workspace auto-verifies on register while offline SSH host does not probe", async () => {
  clearHostReachableForTest();
  const userId = makeUser("ssh-register");
  const sshHost = insertHost(userId, "host-ssh-609", {
    name: "SSH 609",
    kind: "ssh",
    sshTarget: "dev@ssh609.example.test",
  });

  let probeCount = 0;
  const runtime = {
    runRemoteAsync: async (): Promise<RemoteAsyncResult> => {
      probeCount += 1;
      return sshOk("/srv/remote-repo");
    },
  };

  // Host has not been observed online yet -> no automatic background probe.
  const wsOffline = insertWorkspace({
    id: "ws-ssh-offline-609",
    userId,
    projectId: null,
    hostId: sshHost.id,
    cwd: "/srv/offline-repo",
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });
  assert.equal(isHostOnlineForAutoVerify(userId, sshHost), false);
  await autoVerifyWorkspaceOnRegister(userId, sshHost, wsOffline, {
    runtime,
    awaitSsh: true,
  });
  assert.equal(probeCount, 0);
  assert.equal(getPathMappingForWorkspace(userId, wsOffline.id), null);

  // Mark host reachable (e.g., after remote directory browser listing).
  noteHostReachable(userId, sshHost.id);
  assert.equal(isHostOnlineForAutoVerify(userId, sshHost), true);

  const wsOnline = insertWorkspace({
    id: "ws-ssh-online-609",
    userId,
    projectId: null,
    hostId: sshHost.id,
    cwd: "/srv/remote-repo",
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });
  await autoVerifyWorkspaceOnRegister(userId, sshHost, wsOnline, {
    runtime,
    awaitSsh: true,
  });
  assert.equal(probeCount, 1);
  const mapping = getPathMappingForWorkspace(userId, wsOnline.id);
  assert.equal(mapping?.state, "verified");
  assert.equal(mapping?.hostRoot, "/srv/remote-repo");
  assert.equal(mapping?.localRoot, null);
});

test("Issue #609 transparent on-demand auto-verify succeeds for sessions and terminals on online local & SSH hosts", async () => {
  clearHostReachableForTest();
  const userId = makeUser("on-demand");

  // 1. Local unverified workspace -> transparent session + shell terminal scope
  const localHost = insertHost(userId, "host-local-ondemand-609", {
    name: "Local OnDemand",
    kind: "local",
  });
  const localDir = path.join(temp, "ondemand-local-repo");
  fs.mkdirSync(localDir, { recursive: true });
  const wsLocal = insertWorkspace({
    id: "ws-local-ondemand-609",
    userId,
    projectId: null,
    hostId: localHost.id,
    cwd: localDir,
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });
  assert.equal(getPathMappingForWorkspace(userId, wsLocal.id), null);

  const resolvedTerminalCwd = await resolveShellTerminalCwd(userId, localHost, {
    workspaceId: wsLocal.id,
  });
  assert.equal(resolvedTerminalCwd, fs.realpathSync(localDir));
  assert.equal(getPathMappingForWorkspace(userId, wsLocal.id)?.state, "verified");

  // 2. Online SSH unverified workspace -> transparent scope + terminal cwd verification
  const sshHost = insertHost(userId, "host-ssh-ondemand-609", {
    name: "SSH OnDemand",
    kind: "ssh",
    sshTarget: "dev@ondemand.example.test",
  });
  noteHostReachable(userId, sshHost.id);
  const wsSsh = insertWorkspace({
    id: "ws-ssh-ondemand-609",
    userId,
    projectId: null,
    hostId: sshHost.id,
    cwd: "/srv/ssh-project",
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });

  const sshScope = await ensureVerifiedWorkspaceScope(userId, sshHost, wsSsh.id, {
    runRemoteAsync: async () => sshOk("/srv/ssh-project"),
  });
  assert.equal(sshScope.root, "/srv/ssh-project");
  assert.equal(getPathMappingForWorkspace(userId, wsSsh.id)?.state, "verified");

  // 3. Online SSH unverified workspace matched by bare cwd (e.g., SSH terminal / exec)
  const wsSshSub = insertWorkspace({
    id: "ws-ssh-sub-609",
    userId,
    projectId: null,
    hostId: sshHost.id,
    cwd: "/srv/ssh-sub",
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });
  const termCwd = await authorizedTerminalCwd(
    userId,
    sshHost,
    "/srv/ssh-sub/packages/app",
    {
      runRemoteAsync: async (_cfg, cmd) => {
        const script = cmd.join(" ");
        if (script.includes("platform=")) {
          return sshOk("/srv/ssh-sub");
        }
        return {
          ok: true,
          code: 0,
          stdout: "root=/srv/ssh-sub\ntarget=/srv/ssh-sub/packages/app\n",
          stderr: "",
          timedOut: false,
        };
      },
    },
  );
  assert.equal(termCwd, "/srv/ssh-sub/packages/app");
  assert.equal(getPathMappingForWorkspace(userId, wsSshSub.id)?.state, "verified");
});

test("Issue #609 fail-closed on missing dir, permission denied, offline host, auth required, unregistered path, and path traversal", async () => {
  clearHostReachableForTest();
  const userId = makeUser("fail-closed");
  const otherUserId = makeUser("other-tenant");

  const sshHost = insertHost(userId, "host-ssh-fail-609", {
    name: "SSH FailClosed",
    kind: "ssh",
    sshTarget: "dev@fail.example.test",
  });
  noteHostReachable(userId, sshHost.id);

  // Missing directory (exit 3) -> path_unverified (409)
  const wsMissing = insertWorkspace({
    id: "ws-ssh-missing-609",
    userId,
    projectId: null,
    hostId: sshHost.id,
    cwd: "/srv/does-not-exist",
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });
  await assert.rejects(
    () =>
      ensureVerifiedWorkspaceScope(userId, sshHost, wsMissing.id, {
        runRemoteAsync: async () => ({
          ok: false,
          code: 3,
          stdout: "missing\n",
          stderr: "",
          timedOut: false,
        }),
      }),
    (err: unknown) => err instanceof WorkspaceScopeError && err.code === "path_unverified",
  );
  assert.equal(getPathMappingForWorkspace(userId, wsMissing.id)?.errorCode, "path_unverified");

  // Permission denied (exit 4) -> permission_denied (403)
  const wsDenied = insertWorkspace({
    id: "ws-ssh-denied-609",
    userId,
    projectId: null,
    hostId: sshHost.id,
    cwd: "/srv/secret-root",
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });
  await assert.rejects(
    () =>
      ensureVerifiedWorkspaceScope(userId, sshHost, wsDenied.id, {
        runRemoteAsync: async () => ({
          ok: false,
          code: 4,
          stdout: "permission_denied\n",
          stderr: "",
          timedOut: false,
        }),
      }),
    (err: unknown) =>
      err instanceof WorkspaceScopeError &&
      err.code === "permission_denied" &&
      err.status === 403,
  );
  assert.equal(getPathMappingForWorkspace(userId, wsDenied.id)?.errorCode, "permission_denied");

  // Auth required (SSH stderr) -> host_auth_required (409)
  const wsAuth = insertWorkspace({
    id: "ws-ssh-auth-609",
    userId,
    projectId: null,
    hostId: sshHost.id,
    cwd: "/srv/auth-repo",
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });
  await assert.rejects(
    () =>
      ensureVerifiedWorkspaceScope(userId, sshHost, wsAuth.id, {
        runRemoteAsync: async () => ({
          ok: false,
          code: 255,
          stdout: "",
          stderr: "Permission denied (publickey,keyboard-interactive).",
          timedOut: false,
        }),
      }),
    (err: unknown) =>
      err instanceof WorkspaceScopeError && err.code === "host_auth_required",
  );
  assert.equal(getPathMappingForWorkspace(userId, wsAuth.id)?.errorCode, "host_auth_required");

  // Host offline (transport failure) -> host_offline (502)
  const wsOffline = insertWorkspace({
    id: "ws-ssh-netdown-609",
    userId,
    projectId: null,
    hostId: sshHost.id,
    cwd: "/srv/netdown-repo",
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });
  await assert.rejects(
    () =>
      ensureVerifiedWorkspaceScope(userId, sshHost, wsOffline.id, {
        runRemoteAsync: async () => ({
          ok: false,
          code: 255,
          stdout: "",
          stderr: "ssh: connect to host fail.example.test port 22: Connection refused",
          timedOut: false,
        }),
      }),
    (err: unknown) =>
      err instanceof WorkspaceScopeError &&
      err.code === "host_offline" &&
      err.status === 502,
  );

  // Unregistered raw cwd on online SSH host is NEVER auto-registered
  await assert.rejects(
    () =>
      ensureVerifiedWorkspaceScopeForCwd(userId, sshHost, "/etc/passwd", {
        runRemoteAsync: async () => sshOk("/etc/passwd"),
      }),
    (err: unknown) => err instanceof WorkspaceScopeError && err.code === "path_unverified",
  );

  // Cross-tenant isolation: another user cannot verify or use userId's workspace
  await assert.rejects(
    () => verifyWorkspacePath(otherUserId, wsMissing.id),
    (err: unknown) => err instanceof WorkspaceVerifyError && err.code === "not_found",
  );

  // Path traversal stays strictly rejected inside verified scope
  const wsSafe = insertWorkspace({
    id: "ws-ssh-safe-609",
    userId,
    projectId: null,
    hostId: sshHost.id,
    cwd: "/srv/safe-repo",
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });
  const scope = await ensureVerifiedWorkspaceScope(userId, sshHost, wsSafe.id, {
    runRemoteAsync: async () => sshOk("/srv/safe-repo"),
  });
  assert.throws(
    () => resolveScopedHostPath("../../etc/shadow", scope),
    (err: unknown) =>
      err instanceof WorkspaceScopeError &&
      (err.code === "path_outside_scope" || err.code === "invalid_path"),
  );
});

test("Issue #609 single-flight deduplication prevents concurrent SSH probes for the same workspace", async () => {
  clearHostReachableForTest();
  const userId = makeUser("single-flight");
  const sshHost = insertHost(userId, "host-ssh-sf-609", {
    name: "SSH SingleFlight",
    kind: "ssh",
    sshTarget: "dev@sf.example.test",
  });
  noteHostReachable(userId, sshHost.id);
  const ws = insertWorkspace({
    id: "ws-ssh-sf-609",
    userId,
    projectId: null,
    hostId: sshHost.id,
    cwd: "/srv/sf-repo",
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });

  let probeCalls = 0;
  let release!: (result: RemoteAsyncResult) => void;
  const runtime = {
    runRemoteAsync: () => {
      probeCalls += 1;
      return new Promise<RemoteAsyncResult>((resolve) => {
        release = resolve;
      });
    },
  };

  const p1 = verifyWorkspacePath(userId, ws.id, runtime);
  const p2 = verifyWorkspacePath(userId, ws.id, runtime);
  const p3 = ensureVerifiedWorkspaceScope(userId, sshHost, ws.id, runtime);

  assert.equal(probeCalls, 1, "concurrent verifications must share one SSH probe");
  release(sshOk("/srv/sf-repo"));

  const [r1, r2, scope] = await Promise.all([p1, p2, p3]);
  assert.equal(r1.mapping.state, "verified");
  assert.equal(r2.mapping.state, "verified");
  assert.equal(scope.root, "/srv/sf-repo");
  assert.equal(probeCalls, 1);
});

test("Issue #609 POST /:id/sessions with bare cwd fails closed with 403 permission_denied on local host", async () => {
  const userId = makeUser("session-bare-cwd-eacces");
  const user = createUser({
    id: `${userId}-http`,
    username: `${userId}-http-name`,
    passwordHash: hashPassword("secret-609"),
    role: "admin",
  });
  const localHost = insertHost(user.id, "host-local-eacces-609", {
    name: "Local EACCES 609",
    kind: "local",
  });
  const deniedDir = path.join(temp, "local-denied-session-cwd");
  fs.mkdirSync(deniedDir, { recursive: true });
  const realDeniedDir = fs.realpathSync(deniedDir);
  insertWorkspace({
    id: "ws-local-eacces-609",
    userId: user.id,
    projectId: null,
    hostId: localHost.id,
    cwd: realDeniedDir,
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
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
  app.use("/api/hosts", sessionListRouter);
  const listener = await listenOnEphemeralPort(() => http.createServer(app));
  const cookie = `ch_session=${createSessionToken(user.id)}`;
  const originalAccessSync = fs.accessSync;

  try {
    fs.accessSync = ((target: fs.PathLike, mode?: number) => {
      if (path.resolve(String(target)).toLowerCase() === realDeniedDir.toLowerCase()) {
        const err = new Error("EACCES: permission denied") as NodeJS.ErrnoException;
        err.code = "EACCES";
        throw err;
      }
      return originalAccessSync(target, mode);
    }) as typeof fs.accessSync;

    const response = await fetch(
      `${listener.url}/api/hosts/${localHost.id}/sessions`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ provider: "codex", cwd: realDeniedDir }),
      },
    );
    assert.equal(response.status, 403);
    const body = (await response.json()) as { code?: string };
    assert.equal(body.code, "permission_denied");
    assert.equal(
      getPathMappingForWorkspace(user.id, "ws-local-eacces-609")?.errorCode,
      "permission_denied",
    );
  } finally {
    fs.accessSync = originalAccessSync;
    listener.server.closeAllConnections();
    await new Promise<void>((resolve) => listener.server.close(() => resolve()));
  }
});
