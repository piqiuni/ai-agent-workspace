import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { createServer } from "node:http";
import { listenOnEphemeralPort } from "./ephemeral-port.js";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "w19-ssh-zero-test-"));
process.env.CODEX_HUB_DATA = tmpRoot;

const { createSessionToken, hashPassword } = await import("../src/auth.js");
const { createUser, findUserByName } = await import("../src/db/users.js");
const { insertHost, insertWorkspace } = await import("../src/db.js");
const { listHostDirectoryEntries, searchHostFilesByCwd } = await import("../src/hostFiles.js");
const { hostFilesRouter } = await import("../src/routes/hostFiles.js");
const { mediaRouter } = await import("../src/routes/media.js");
const { discoverRemoteAgySessions, readRemoteAgySessionTranscript } = await import("../src/sessions/remoteAgySessions.js");
const { ensureSshWorkspaceForCwd, resolveRemoteSshArtifactPath } = await import("../src/remoteArtifactScope.js");
const { selectBalancedSessions } = await import("../src/routes/conversationDiscoveryHelpers.js");

test.after(() => {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    /* Windows SQLite lock clears on process exit */
  }
});

test("#202 listHostDirectoryEntries & searchHostFilesByCwd work on local and SSH hosts without CLI", async () => {
  const localDir = path.join(tmpRoot, "sample-repo");
  fs.mkdirSync(path.join(localDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(localDir, ".git"), { recursive: true });
  fs.writeFileSync(path.join(localDir, "README.md"), "# Demo");
  fs.writeFileSync(path.join(localDir, "src", "index.ts"), "export const ok = 1;");
  fs.writeFileSync(path.join(localDir, ".git", "HEAD"), "ref: refs/heads/main");

  const localListing = await listHostDirectoryEntries(
    { name: "win", kind: "local" },
    localDir,
  );
  assert.equal(localListing.entries[0]?.kind, "dir");
  assert.ok(localListing.entries.some((e) => e.name === "src" && e.kind === "dir"));
  assert.ok(localListing.entries.some((e) => e.name === "README.md" && e.kind === "file"));

  const localHits = await searchHostFilesByCwd({ name: "win", kind: "local" }, localDir, "index");
  assert.equal(localHits.length, 1);
  assert.equal(localHits[0]?.path, "src/index.ts");

  const sshListing = await listHostDirectoryEntries(
    { name: "zgca", kind: "ssh", sshTarget: "root@115.190.90.101", sshPort: 26308 },
    "/personal_fast_storage",
    {
      runRemoteAsync: async (_cfg, cmd) => {
        assert.equal(cmd[0], "python3");
        return {
          ok: true,
          code: 0,
          timedOut: false,
          stderr: "",
          stdout: JSON.stringify({
            path: "/personal_fast_storage",
            parentPath: "/",
            homePath: "/root",
            entries: [
              { name: "projectA", path: "/personal_fast_storage/projectA", kind: "dir", size: null, mtimeMs: 1000 },
              { name: "notes.md", path: "/personal_fast_storage/notes.md", kind: "file", size: 42, mtimeMs: 1000 },
            ],
            truncated: false,
          }),
        };
      },
    },
  );
  assert.equal(sshListing.path, "/personal_fast_storage");
  assert.equal(sshListing.entries.length, 2);

  const sshHits = await searchHostFilesByCwd(
    { name: "zgca", kind: "ssh", sshTarget: "root@115.190.90.101", sshPort: 26308 },
    "/personal_fast_storage",
    "notes",
    20,
    async () => ({
      ok: true,
      code: 0,
      timedOut: false,
      stderr: "",
      stdout: JSON.stringify({ files: [{ path: "notes.md", root: "/personal_fast_storage", name: "notes.md" }] }),
    }),
  );
  assert.equal(sshHits[0]?.path, "notes.md");
});

test("#202 discoverRemoteAgySessions & readRemoteAgySessionTranscript read SSH AGY state safely", async () => {
  const cfg = { name: "zgca", kind: "ssh" as const, sshTarget: "root@115.190.90.101", sshPort: 26308 };
  const items = await discoverRemoteAgySessions(cfg, {
    runRemoteAsync: async () => ({
      ok: true,
      code: 0,
      timedOut: false,
      stderr: "",
      stdout: JSON.stringify({
        sessions: [
          { cid: "conv-12345678", updatedAt: 1_796_700_000_000, title: "Dual camera check", preview: "Done", cwd: "/personal_fast_storage/proj", archived: false },
        ],
      }),
    }),
  });
  assert.equal(items.length, 1);
  assert.equal(items[0]?.id, "agy:conv-12345678");
  assert.equal(items[0]?.cwd, "/personal_fast_storage/proj");
  assert.equal(items[0]?.ownership, "linked-readonly");

  const line1 = JSON.stringify({ type: "USER_INPUT", timestamp: "2026-12-08T10:00:00Z", content: "Inspect depth report" });
  const line2 = JSON.stringify({ type: "PLANNER_RESPONSE", timestamp: "2026-12-08T10:00:05Z", content: "Depth RMSE is 0.39mm." });
  const tx = await readRemoteAgySessionTranscript(cfg, "agy:conv-12345678", {
    runRemoteAsync: async () => ({
      ok: true,
      code: 0,
      timedOut: false,
      stderr: "",
      stdout: JSON.stringify({
        found: true,
        mtimeMs: 1_796_700_005_000,
        size: 180,
        lines: [line1, line2],
        dbMeta: { title: "Dual camera check", preview: "Done", cwd: "/personal_fast_storage/proj", parentConversationId: "", archived: false },
      }),
    }),
  });
  assert.ok(tx);
  assert.equal(tx.turns.length, 1);
  assert.equal(tx.session.title, "Inspect depth report");
  assert.equal(tx.session.cwd, "/personal_fast_storage/proj");
});

test("#202 ensureSshWorkspaceForCwd auto-verifies SSH cwd & resolveRemoteSshArtifactPath allows safe remote artifacts and blocks secrets", async () => {
  const uniq = crypto.randomUUID().slice(0, 8);
  const uname = `ssh-test-${uniq}`;
  const user = findUserByName(uname) ?? createUser({ id: `u-${uniq}`, username: uname, passwordHash: hashPassword("pw"), role: "admin" });
  const host = insertHost(user.id, `zgca-${uniq}`, { name: "zgca", kind: "ssh", sshTarget: "root@115.190.90.101", sshPort: 26308, enabled: true });

  const verified = await ensureSshWorkspaceForCwd(user.id, host, "/personal_fast_storage/nav", {
    runRemoteAsync: async () => ({
      ok: true,
      code: 0,
      timedOut: false,
      stderr: "",
      stdout: "root=/personal_fast_storage/nav\nplatform=Linux\nhome=/root\n",
    }),
  });
  assert.equal(verified.scope.root, "/personal_fast_storage/nav");
  assert.equal(verified.scope.mapping.state, "verified");

  // Rejects bare /root or /etc as unrestricted workspace root
  await assert.rejects(
    ensureSshWorkspaceForCwd(user.id, host, "/root", {
      runRemoteAsync: async () => ({ ok: true, code: 0, timedOut: false, stderr: "", stdout: "root=/root\nplatform=Linux\nhome=/root\n" }),
    }),
    /restricted|system directories/i,
  );

  // Secret paths blocked before ever spawning SSH
  const blocked = await resolveRemoteSshArtifactPath(host.config, "/root/.ssh/id_rsa", {
    runRemoteAsync: async () => {
      throw new Error("should not invoke SSH for secret path");
    },
  });
  assert.equal(blocked, null);

  const allowed = await resolveRemoteSshArtifactPath(host.config, "/home/ldl/.gemini/antigravity-cli/brain/abc/plot.png", {
    runRemoteAsync: async () => ({
      ok: true,
      code: 0,
      timedOut: false,
      stderr: "",
      stdout: JSON.stringify({ ok: true, realPath: "/home/ldl/.gemini/antigravity-cli/brain/abc/plot.png" }),
    }),
  });
  assert.equal(allowed?.realPath, "/home/ldl/.gemini/antigravity-cli/brain/abc/plot.png");

  // HTTP /api/hosts/:id/files endpoint serves local files cleanly
  const browseDir = path.join(tmpRoot, "http-browse");
  fs.mkdirSync(browseDir, { recursive: true });
  const localHost = insertHost(user.id, `local-${uniq}`, { name: "win", kind: "local", enabled: true });
  insertWorkspace({ id: `ws-${uniq}`, userId: user.id, projectId: null, hostId: localHost.id, cwd: browseDir, branch: null, kind: "checkout", parentWorkspaceId: null });

  const token = createSessionToken(user.id);
  const app = express();
  app.use((req, _res, next) => {
    const raw = req.headers.cookie ?? "";
    const parsedCookies: Record<string, string> = {};
    for (const part of raw.split(";")) {
      const eq = part.indexOf("=");
      if (eq > 0) parsedCookies[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
    }
    (req as express.Request & { cookies: Record<string, string> }).cookies = parsedCookies;
    next();
  });
  app.use(express.json());
  app.use("/api/hosts", hostFilesRouter);
  app.use("/api/hosts", mediaRouter);

  const { server: srv, port } = await listenOnEphemeralPort(() => createServer(app));
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/hosts/${localHost.id}/files?path=${encodeURIComponent(browseDir)}`, {
      headers: { Cookie: `ch_session=${token}` },
    });
    assert.equal(res.status, 200);
    const json = (await res.json()) as { path: string };
    assert.ok(json.path.toLowerCase().includes("http-browse"));
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test("#202 selectBalancedSessions prevents high-volume AGY chats from starving Codex or Claude", () => {
  const agy = Array.from({ length: 200 }, (_, i) => ({
    hostId: "zgca",
    provider: "agy" as const,
    updatedAt: 2_000_000 - i,
  }));
  const codex = Array.from({ length: 50 }, (_, i) => ({
    hostId: "zgca",
    provider: "codex" as const,
    updatedAt: 1_000_000 - i,
  }));
  const combined = [...agy, ...codex].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  const picked = selectBalancedSessions(combined, 200);
  assert.equal(picked.length, 200);
  const codexCount = picked.filter((item) => item.provider === "codex").length;
  const agyCount = picked.filter((item) => item.provider === "agy").length;
  assert.ok(codexCount >= 25, `expected codex to keep >= 25 slots, got ${codexCount}`);
  assert.ok(agyCount > 0, "expected agy slots present");
});
