import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import express from "express";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-issue-189-"));
const dataDir = path.join(tempRoot, "hub-data");
const brainDir = path.join(tempRoot, "agy-root", "brain");
const paseoDir = path.join(tempRoot, "paseo-home");
const workspaceDir = path.join(tempRoot, "workspace-main");
const outsideUnsafeDir = path.join(tempRoot, "outside-secret");
const sshDir = path.join(tempRoot, "fake-home", ".ssh");

fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(brainDir, { recursive: true });
fs.mkdirSync(path.join(paseoDir, "agents", "demo"), { recursive: true });
fs.mkdirSync(workspaceDir, { recursive: true });
fs.mkdirSync(outsideUnsafeDir, { recursive: true });
fs.mkdirSync(sshDir, { recursive: true });

process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "issue-189-test-secret";
process.env.ANTIGRAVITY_BRAIN_DIR = brainDir;
process.env.PASEO_HOME = paseoDir;

const pngBytes = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64",
);

const brainCidDir = path.join(brainDir, "a5abb0c1-59a3-4834-b251-384b91fb10d5");
fs.mkdirSync(brainCidDir, { recursive: true });
const brainImagePath = path.join(brainCidDir, "mesh_fg_and_office_da2.png");
fs.writeFileSync(brainImagePath, pngBytes);
fs.writeFileSync(path.join(brainCidDir, "notes.md"), "# Mesh Notes\nOK\n");

// Secret / outside files that MUST stay blocked
fs.writeFileSync(path.join(brainCidDir, "auth.json"), '{"OPENAI_API_KEY":"sk-secret"}');
fs.writeFileSync(path.join(brainCidDir, "server.key"), "PRIVATE KEY");
fs.writeFileSync(path.join(outsideUnsafeDir, "leak.png"), pngBytes);
fs.writeFileSync(path.join(sshDir, "id_rsa"), "PRIVATE");

// Archived AGY session in conversation_summaries.db + Paseo agent JSON
const agyRootDir = path.dirname(brainDir);
const summaryDb = new DatabaseSync(path.join(agyRootDir, "conversation_summaries.db"));
summaryDb.exec(`
  CREATE TABLE conversation_summaries (
    conversation_id TEXT,
    title TEXT NOT NULL DEFAULT "",
    preview TEXT NOT NULL DEFAULT "",
    workspace_uris TEXT NOT NULL DEFAULT "[]",
    parent_conversation_id TEXT NOT NULL DEFAULT ""
  );
  CREATE TABLE conversations_fts (
    conversation_id TEXT,
    archived INTEGER DEFAULT 0
  );
`);

const paseoArchivedCid = "dac9b2d2-8909-4f12-aa2b-313b1cb6e835";
const ftsArchivedCid = "11111111-2222-4333-8444-555555555555";
const activeCid = "22222222-3333-4444-8555-666666666666";

for (const [cid, text] of [
  [paseoArchivedCid, "Paseo 归档但 AGY 磁盘仍在的对话"],
  [ftsArchivedCid, "AGY FTS 标记 archived=1 的对话"],
  [activeCid, "活跃对话"],
]) {
  const logsDir = path.join(brainDir, cid, ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(
    path.join(logsDir, "transcript_full.jsonl"),
    [
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-12-07T16:13:09.000Z",
        cwd: workspaceDir,
        content: `<USER_REQUEST>${text}</USER_REQUEST>`,
      }),
      JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-07T16:14:09.000Z",
        content: "Done.",
      }),
    ].join("\n") + "\n",
  );
}

summaryDb.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)").run(
  ftsArchivedCid,
  "AGY FTS archived chat",
  "archived",
  JSON.stringify([`file:///${workspaceDir.replace(/\\/g, "/")}`]),
  "",
);
summaryDb.prepare("INSERT INTO conversations_fts VALUES (?, ?)").run(ftsArchivedCid, 1);
summaryDb.close();

fs.writeFileSync(
  path.join(paseoDir, "agents", "demo", "d67e66cd-53ef-494f-bb6b-ce3180e9a52e.json"),
  JSON.stringify({
    id: "d67e66cd-53ef-494f-bb6b-ce3180e9a52e",
    provider: "antigravity",
    cwd: workspaceDir,
    title: "对话 bda35bb7",
    lastStatus: "closed",
    archivedAt: "2026-12-07T17:29:12.067Z",
    runtimeInfo: {
      provider: "antigravity",
      sessionId: `plugin:{"version":1,"data":{"sessionId":"${paseoArchivedCid}"}}`,
    },
  }),
);

const dbMod = await import("../src/db.js");
const authMod = await import("../src/auth.js");
const { conversationIdentityKey } = await import("../src/contracts.js");
const { clearAgySummariesDbCache } = await import("../src/sessions/localSessionUtils.js");
const { invalidateLocalPaseoCache } = await import("../src/sessions/localPaseoSessions.js");
const { conversationsRouter } = await import("../src/routes/conversations.js");
const { mediaRouter } = await import("../src/routes/media.js");
const { setLocalFileLauncherForTest } = await import("../src/localFileActions.js");

const user = dbMod.createUser({
  id: "user-189",
  username: "tester-189",
  passwordHash: authMod.hashPassword("secret-189"),
  role: "admin",
});
const localHost = dbMod.insertHost(user.id, "host-local-189", {
  name: "Local 189",
  kind: "local",
  enabled: true,
});
const sshHost = dbMod.insertHost(user.id, "host-ssh-189", {
  name: "SSH 189",
  kind: "ssh",
  sshTarget: "dev@example.com",
  enabled: true,
});
const workspaceRow = dbMod.insertWorkspace({
  id: "ws-main-189",
  userId: user.id,
  projectId: null,
  hostId: localHost.id,
  cwd: workspaceDir,
  branch: null,
  kind: "checkout",
  parentWorkspaceId: null,
});

const app = express();
app.use(express.json());
const sessionToken = authMod.createSessionToken(user.id);
app.use((req, _res, next) => {
  (req as express.Request & { cookies?: Record<string, string>; user?: unknown }).cookies = {
    ch_session: sessionToken,
  };
  (req as express.Request & { user?: unknown }).user = user;
  next();
});
app.use("/api/sessions", conversationsRouter);
app.use("/api/hosts", mediaRouter);

const server = await new Promise<import("node:http").Server>((resolve) => {
  const srv = app.listen(0, "127.0.0.1", () => resolve(srv));
});
const port = (server.address() as { port: number }).port;
const baseUrl = `http://127.0.0.1:${port}`;

test.after(() => {
  setLocalFileLauncherForTest(null);
  server.closeAllConnections?.();
  server.close();
  try { dbMod.db.close(); } catch { /* ignore */ }
  try { fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
});

test("#189-1 Paseo archivedAt and AGY FTS archived propagate into /api/sessions and hide archived chats from active list", async () => {
  clearAgySummariesDbCache();
  invalidateLocalPaseoCache(paseoDir);

  const activeResp = await fetch(`${baseUrl}/api/sessions?provider=agy&host=${localHost.id}&archived=0`);
  assert.equal(activeResp.status, 200);
  const activeBody = (await activeResp.json()) as {
    sessions: Array<{ nativeId: string; archived: boolean }>;
  };
  assert.equal(activeBody.sessions.some((s) => s.nativeId === activeCid), true);
  assert.equal(activeBody.sessions.some((s) => s.nativeId === paseoArchivedCid), false, "Paseo archived AGY chat must be hidden when archived=0");
  assert.equal(activeBody.sessions.some((s) => s.nativeId === ftsArchivedCid), false, "AGY FTS archived chat must be hidden when archived=0");

  const archResp = await fetch(`${baseUrl}/api/sessions?provider=agy&host=${localHost.id}&archived=1`);
  assert.equal(archResp.status, 200);
  const archBody = (await archResp.json()) as {
    sessions: Array<{ nativeId: string; archived: boolean }>;
  };
  assert.equal(archBody.sessions.some((s) => s.nativeId === paseoArchivedCid && s.archived), true);
  assert.equal(archBody.sessions.some((s) => s.nativeId === ftsArchivedCid && s.archived), true);

  // Explicit unarchive in Sovrel restores the chat even if Paseo still has archivedAt
  await new Promise((r) => setTimeout(r, 15));
  const restoreResp = await fetch(`${baseUrl}/api/sessions/state`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      provider: "agy",
      hostId: localHost.id,
      nativeId: paseoArchivedCid,
      identityKey: conversationIdentityKey({ providerId: "agy", hostId: localHost.id, nativeId: paseoArchivedCid }),
      archived: false,
    }),
  });
  assert.equal(restoreResp.status, 200);

  const restoredList = await fetch(`${baseUrl}/api/sessions?provider=agy&host=${localHost.id}&archived=0`);
  const restoredBody = (await restoredList.json()) as { sessions: Array<{ nativeId: string }> };
  assert.equal(restoredBody.sessions.some((s) => s.nativeId === paseoArchivedCid), true);
});

test("#189-2 Trusted local agent brain artifacts mount, preview, reveal, and open-default cleanly while secrets and unsafe outside paths stay blocked", async () => {
  const launched: Array<{ kind: string; realPath: string }> = [];
  setLocalFileLauncherForTest((kind, realPath) => launched.push({ kind, realPath }));

  // 1. Mount forward-slash image path from AGY brain dir even when session workspace is workspace-main
  const mountImg = await fetch(`${baseUrl}/api/hosts/${localHost.id}/media/mount`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      workspaceId: workspaceRow.id,
      cwd: workspaceDir,
      path: brainImagePath.replace(/\\/g, "/"),
    }),
  });
  assert.equal(mountImg.status, 200);
  const imgBody = (await mountImg.json()) as { media: string; kind: string; url: string };
  assert.equal(imgBody.kind, "image");

  const readImg = await fetch(`${baseUrl}/api/hosts/${localHost.id}/media?media=${imgBody.media}`);
  assert.equal(readImg.status, 200);
  assert.equal(Buffer.from(await readImg.arrayBuffer()).equals(pngBytes), true);

  // 2. Reveal & open-default work on AGY brain files too
  const revealRes = await fetch(`${baseUrl}/api/hosts/${localHost.id}/files/reveal`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ workspaceId: workspaceRow.id, path: brainImagePath }),
  });
  assert.equal(revealRes.status, 200);
  assert.equal(launched.at(-1)?.kind, "reveal");

  // 3. Secret basenames INSIDE brain dir MUST still return 403!
  for (const secretName of ["auth.json", "server.key"]) {
    const blocked = await fetch(`${baseUrl}/api/hosts/${localHost.id}/media/mount`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workspaceId: workspaceRow.id,
        path: path.join(brainCidDir, secretName),
      }),
    });
    assert.equal(blocked.status, 403, `${secretName} must stay blocked`);
    assert.equal(((await blocked.json()) as { code?: string }).code, "path_outside_scope");
  }

  // 4. Generic outside path and .ssh key MUST return 403!
  for (const badPath of [path.join(outsideUnsafeDir, "leak.png"), path.join(sshDir, "id_rsa")]) {
    const blocked = await fetch(`${baseUrl}/api/hosts/${localHost.id}/media/mount`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceId: workspaceRow.id, path: badPath }),
    });
    assert.equal(blocked.status, 403, `${badPath} must stay blocked`);
  }

  // 5. Remote SSH host NEVER uses local artifact fallback
  const remoteBlocked = await fetch(`${baseUrl}/api/hosts/${sshHost.id}/media/mount`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ cwd: "/srv/app", path: brainImagePath }),
  });
  assert.notEqual(remoteBlocked.status, 200);
});
