import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "w21-quick-window-test-"));
process.env.CODEX_HUB_DATA = tmpRoot;

const dbMod = await import("../src/db.js");
const authMod = await import("../src/auth.js");
const qwMod = await import("../src/quickWindow.js");
const { createQuickWindowRouter } = await import("../src/routes/quickWindow.js");
const helpersMod = await import("../src/routes/conversationStateHelpers.js");

test.after(() => {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    /* ignore cleanup timing */
  }
});

test("QuickWindowSettings persist cleanly, clamp bounds, and isolate scratch directories", () => {
  const userId = "u-qw-settings";
  dbMod.createUser({
    id: userId,
    username: "qw_settings_user",
    passwordHash: authMod.hashPassword("pw-123456"),
    role: "admin",
  });

  const defaults = qwMod.getUserQuickWindowSettings(userId);
  assert.equal(defaults.enabled, true);
  assert.equal(defaults.shortcut, "Ctrl+Shift+Space");
  assert.equal(defaults.defaultMode, "temporary");
  assert.equal(defaults.alwaysOnTop, true);
  assert.equal(defaults.hideOnBlurWhenUnpinned, true);
  assert.equal(defaults.startCompact, true);

  const updated = qwMod.setUserQuickWindowSettings(userId, {
    defaultMode: "project",
    defaultProvider: "claude-code",
    defaultProject: { hostId: "h-local", logicalProjectId: "p1", workspaceId: "w1", cwd: "C:\\demo" },
    shortcut: "Alt+Space",
    alwaysOnTop: false,
    autoNewMinutes: 99999,
    retentionDays: -5,
  });
  assert.equal(updated.defaultMode, "project");
  assert.equal(updated.defaultProvider, "claude-code");
  assert.equal(updated.defaultProject?.workspaceId, "w1");
  assert.equal(updated.shortcut, "Alt+Space");
  assert.equal(updated.alwaysOnTop, false);
  assert.equal(updated.autoNewMinutes, 1440);
  assert.equal(updated.retentionDays, 0);

  const cleared = qwMod.setUserQuickWindowSettings(userId, { defaultProject: null });
  assert.equal(cleared.defaultProject, null);

  const scratch = qwMod.ensureQuickWindowScratchDir(userId);
  assert.ok(fs.existsSync(scratch));
  assert.ok(scratch.includes("quick-scratch"));
});

test("ephemeral filter helpers exclude temporary chats by default and expose them for history", () => {
  assert.equal(helpersMod.parseEphemeralSessionFilter(undefined), "exclude");
  assert.equal(helpersMod.parseEphemeralSessionFilter("only"), "only");
  assert.equal(helpersMod.parseEphemeralSessionFilter("include"), "include");
  assert.equal(helpersMod.parseEphemeralSessionFilter("invalid"), null);

  assert.equal(helpersMod.matchesEphemeralSessionFilter(true, "exclude"), false);
  assert.equal(helpersMod.matchesEphemeralSessionFilter(false, "exclude"), true);
  assert.equal(helpersMod.matchesEphemeralSessionFilter(true, "only"), true);
  assert.equal(helpersMod.matchesEphemeralSessionFilter(false, "only"), false);
  assert.equal(helpersMod.matchesEphemeralSessionFilter(true, "include"), true);
});

test("HTTP /api/quick-window enforces auth, isolates temporary sessions, promotes, and prunes", async () => {
  const userId = "u-qw-http";
  const otherId = "u-qw-other";
  dbMod.createUser({
    id: userId,
    username: "qw_http",
    passwordHash: authMod.hashPassword("pw-123456"),
    role: "admin",
  });
  dbMod.createUser({
    id: otherId,
    username: "qw_other",
    passwordHash: authMod.hashPassword("pw-123456"),
    role: "member",
  });

  dbMod.insertHost(userId, "h-local", {
    name: "win",
    kind: "local",
    enabled: true,
    providers: ["codex", "agy", "claude-code"],
  });

  const repoDir = path.join(tmpRoot, "verified-repo");
  fs.mkdirSync(repoDir, { recursive: true });
  const realRepo = fs.realpathSync(repoDir);
  dbMod.insertProject(userId, "proj-1", "Verified Repo");
  dbMod.insertWorkspace({
    id: "ws-1",
    userId,
    projectId: "proj-1",
    hostId: "h-local",
    cwd: realRepo,
    branch: "main",
    kind: "checkout",
    parentWorkspaceId: null,
  });
  dbMod.savePathMapping({
    userId,
    workspaceId: "ws-1",
    hostId: "h-local",
    localRoot: realRepo,
    hostRoot: realRepo,
    state: "verified",
    platform: process.platform === "win32" ? "win32" : "posix",
    caseSensitivity: process.platform === "win32" ? "insensitive" : "sensitive",
    homePath: os.homedir(),
    verifiedAt: Date.now(),
    errorCode: null,
    error: null,
  });

  let seq = 0;
  const startedPayloads: Array<{ provider: string; cwd: string }> = [];
  const router = createQuickWindowRouter({
    startProviderSession: async ({ provider, cwd }) => {
      seq += 1;
      startedPayloads.push({ provider, cwd });
      return {
        sessionId: `sess-${seq}`,
        session: { id: `sess-${seq}`, title: `Chat ${seq}`, cwd, updatedAt: Date.now() },
      };
    },
  });

  const app = express();
  app.use((req, _res, next) => {
    const out: Record<string, string> = {};
    for (const part of String(req.headers.cookie ?? "").split(";")) {
      const idx = part.indexOf("=");
      if (idx > 0) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
    (req as express.Request & { cookies: Record<string, string> }).cookies = out;
    next();
  });
  app.use(express.json());
  app.use("/api/quick-window", router);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}/api/quick-window`;
  const cookie = `ch_session=${authMod.createSessionToken(userId)}`;
  const otherCookie = `ch_session=${authMod.createSessionToken(otherId)}`;

  try {
    // Rejects unauthenticated
    const unauth = await fetch(`${baseUrl}/settings`);
    assert.equal(unauth.status, 401);
    const unauthBootstrap = await fetch(`${baseUrl}/bootstrap`);
    assert.equal(unauthBootstrap.status, 401);

    // 0. Aggregated bootstrap returns settings, hosts, projects, profiles, history, voiceDuplexSettings & capabilities
    const bootRes = await fetch(`${baseUrl}/bootstrap`, { headers: { cookie } });
    assert.equal(bootRes.status, 200);
    assert.equal(bootRes.headers.get("cache-control"), "no-store");
    const bootBody = (await bootRes.json()) as {
      settings: { shortcut: string };
      hosts: Array<{ id: string }>;
      projects: Array<{ id: string; workspaces: Array<{ id: string }> }>;
      profiles: unknown[];
      history: unknown[];
      voiceDuplexSettings: { enabled: boolean; voiceAutoApproveAllowed: boolean };
      providerCapabilitiesByHost: Record<string, Array<{ hostId: string; provider: string }>>;
    };
    assert.equal(bootBody.settings.shortcut, "Ctrl+Shift+Space");
    assert.ok(bootBody.hosts.some((h) => h.id === "h-local"));
    assert.ok(bootBody.projects.some((p) => p.id === "proj-1" && p.workspaces.some((w) => w.id === "ws-1")));
    assert.ok(Array.isArray(bootBody.profiles));
    assert.ok(Array.isArray(bootBody.history));
    assert.equal(bootBody.voiceDuplexSettings.voiceAutoApproveAllowed, false);
    assert.ok((bootBody.providerCapabilitiesByHost["h-local"] ?? []).length > 0);
    assert.ok(bootBody.providerCapabilitiesByHost["h-local"]?.every((c) => c.hostId === "h-local"));

    // 1. Temporary session created in scratch dir and marked ephemeral
    const tempRes = await fetch(`${baseUrl}/sessions`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ mode: "temporary", provider: "claude-code", title: "Quick note" }),
    });
    assert.equal(tempRes.status, 201);
    const tempBody = (await tempRes.json()) as {
      mode: string;
      ephemeral: boolean;
      identityKey: string;
      cwd: string;
    };
    assert.equal(tempBody.mode, "temporary");
    assert.equal(tempBody.ephemeral, true);
    assert.ok(tempBody.cwd.includes("quick-scratch"));
    assert.equal(startedPayloads[0]?.provider, "claude-code");

    // 2. Project session created in verified repo and NOT marked ephemeral
    const projRes = await fetch(`${baseUrl}/sessions`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ mode: "project", workspaceId: "ws-1", provider: "codex" }),
    });
    assert.equal(projRes.status, 201);
    const projBody = (await projRes.json()) as { mode: string; ephemeral: boolean; cwd: string };
    assert.equal(projBody.mode, "project");
    assert.equal(projBody.ephemeral, false);
    assert.equal(projBody.cwd, realRepo);

    // 3. History lists only temporary chat
    const histRes = await fetch(`${baseUrl}/history?q=Quick`, { headers: { cookie } });
    assert.equal(histRes.status, 200);
    const histBody = (await histRes.json()) as { items: Array<{ identityKey: string; title: string }> };
    assert.equal(histBody.items.length, 1);
    assert.equal(histBody.items[0]?.identityKey, tempBody.identityKey);
    assert.equal(histBody.items[0]?.title, "Quick note");

    // 4. Cross-user promote fails 404
    const crossPromote = await fetch(
      `${baseUrl}/history/${encodeURIComponent(tempBody.identityKey)}/promote`,
      {
        method: "POST",
        headers: { cookie: otherCookie, "content-type": "application/json" },
        body: JSON.stringify({ workspaceId: "ws-1" }),
      },
    );
    assert.equal(crossPromote.status, 404);

    // 5. Promote moves temporary chat to project and removes it from ephemeral history
    const promoteRes = await fetch(
      `${baseUrl}/history/${encodeURIComponent(tempBody.identityKey)}/promote`,
      {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ workspaceId: "ws-1" }),
      },
    );
    assert.equal(promoteRes.status, 200);
    const promoteBody = (await promoteRes.json()) as {
      state: { ephemeral: boolean; promotedWorkspaceId: string; promotedProjectId: string };
    };
    assert.equal(promoteBody.state.ephemeral, false);
    assert.equal(promoteBody.state.promotedWorkspaceId, "ws-1");
    assert.equal(promoteBody.state.promotedProjectId, "proj-1");

    const afterPromoteHist = await fetch(`${baseUrl}/history`, { headers: { cookie } });
    const afterPromoteBody = (await afterPromoteHist.json()) as { items: unknown[] };
    assert.equal(afterPromoteBody.items.length, 0);

    // 6. Create another temporary chat and delete + batch prune
    const temp2 = (await (
      await fetch(`${baseUrl}/sessions`, {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ mode: "temporary", provider: "agy", title: "Scratch 2" }),
      })
    ).json()) as { identityKey: string };
    const delOne = await fetch(`${baseUrl}/history/${encodeURIComponent(temp2.identityKey)}`, {
      method: "DELETE",
      headers: { cookie },
    });
    assert.equal(delOne.status, 200);

    const temp3 = await fetch(`${baseUrl}/sessions`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ mode: "temporary", provider: "codex", title: "Scratch 3" }),
    });
    assert.equal(temp3.status, 201);

    const pruneAll = await fetch(`${baseUrl}/history`, { method: "DELETE", headers: { cookie } });
    assert.equal(pruneAll.status, 200);
    const pruneBody = (await pruneAll.json()) as { deletedCount: number };
    assert.equal(pruneBody.deletedCount, 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
