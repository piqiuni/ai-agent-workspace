import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { createServer } from "node:http";
import { listenOnEphemeralPort } from "./ephemeral-port.js";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "w19-slash-mentions-test-"));
const homeDir = path.join(tmpRoot, "home");
const workspaceDir = path.join(tmpRoot, "repo");
fs.mkdirSync(path.join(homeDir, ".claude", "commands"), { recursive: true });
fs.mkdirSync(path.join(homeDir, ".codex", "skills", "global-helper"), { recursive: true });
fs.mkdirSync(path.join(workspaceDir, ".claude", "commands"), { recursive: true });
fs.mkdirSync(path.join(workspaceDir, ".agents", "skills", "repo-audit"), { recursive: true });

process.env.CODEX_HUB_DATA = path.join(tmpRoot, "data");
process.env.CODEX_HUB_SKILLS_HOME = homeDir;
process.env.CODEX_HUB_MCP_SKILLS_HOME = homeDir;

const { createSessionToken, hashPassword } = await import("../src/auth.js");
const { insertHost } = await import("../src/db.js");
const { createUser } = await import("../src/db/users.js");
const { collectHostSlashCommands } = await import("../src/slashCommands.js");
const { slashCommandsRouter } = await import("../src/routes/slashCommands.js");

test.after(() => {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    /* ignore cleanup timing */
  }
});

test("#206 collectHostSlashCommands merges builtins, skills, .claude/commands, and MCP servers locally", async () => {
  const userId = `u-${crypto.randomUUID()}`;
  const hostId = `h-${crypto.randomUUID()}`;
  const host = {
    id: hostId,
    user_id: userId,
    config: { name: "local-dev", kind: "local" as const },
    created_at: 1,
  };

  fs.writeFileSync(
    path.join(homeDir, ".codex", "skills", "global-helper", "SKILL.md"),
    "---\nname: global-helper\ndescription: Summarize git diffs fast\n---\nBody text",
  );
  fs.writeFileSync(
    path.join(homeDir, ".claude", "commands", "deploy-check.md"),
    "---\ndescription: Run production preflight checks\n---\nRun checks",
  );
  fs.writeFileSync(
    path.join(workspaceDir, ".claude", "commands", "review.md"),
    "---\ndescription: Custom project review command\n---\nInspect diff",
  );
  fs.writeFileSync(
    path.join(workspaceDir, ".agents", "skills", "repo-audit", "SKILL.md"),
    "# Audit Repo\nCheck architecture and invariants.",
  );
  fs.writeFileSync(
    path.join(homeDir, ".codex", "config.toml"),
    '[mcp_servers.github]\ncommand = "npx"\nargs = ["-y", "@modelcontextprotocol/server-github"]\nenabled = true\n',
  );

  const claudeResult = await collectHostSlashCommands({
    userId,
    host,
    provider: "claude-code",
    cwd: workspaceDir,
  });

  assert.equal(claudeResult.provider, "claude-code");
  assert.ok(claudeResult.skills.some((s) => s.id === "global-helper" && s.scope === "global"));
  assert.ok(claudeResult.skills.some((s) => s.id === "deploy-check" && s.scope === "global"));
  assert.ok(claudeResult.skills.some((s) => s.id === "repo-audit" && s.scope === "project"));
  assert.ok(claudeResult.mcpServers.some((m) => m.name === "github" && m.enabled));

  // Skill overrides builtin of the same name (`review`)
  const reviewCmd = claudeResult.commands.find((c) => c.name === "review");
  assert.ok(reviewCmd, "expected /review command");
  assert.equal(reviewCmd?.source, "skill");
  assert.equal(reviewCmd?.description, "Custom project review command");

  // Builtins and MCP shortcut are present
  assert.ok(claudeResult.commands.some((c) => c.name === "cost" && c.source === "builtin"));
  assert.ok(claudeResult.commands.some((c) => c.name === "mcp:github" && c.source === "mcp"));

  // AGY builtins are returned when provider === "agy"
  const agyResult = await collectHostSlashCommands({
    userId,
    host,
    provider: "agy",
    cwd: workspaceDir,
  });
  assert.ok(agyResult.commands.some((c) => c.name === "grill-me" && c.source === "builtin"));
  assert.ok(agyResult.commands.some((c) => c.name === "boost" && c.source === "builtin"));
});

test("#206 collectHostSlashCommands discovers SSH skills/MCP zero-install and falls back gracefully", async () => {
  const host = {
    id: "ssh-1",
    user_id: "user-ssh",
    config: { name: "zgca", kind: "ssh" as const, sshTarget: "user@zgca" },
    created_at: 1,
  };

  const remoteOk = await collectHostSlashCommands({
    userId: "user-ssh",
    host,
    provider: "codex",
    cwd: "/home/ldl/project",
    runRemoteFn: async () => ({
      ok: true,
      code: 0,
      signal: null,
      timedOut: false,
      stdout: JSON.stringify({
        skills: [
          { id: "gpu-bench", name: "gpu-bench", description: "Run GPU throughput bench", source: "codex", scope: "global" },
        ],
        mcpServers: [
          { name: "sqlite-remote", source: "claude", transport: "stdio", enabled: true },
        ],
      }),
      stderr: "",
    }),
  });

  assert.equal(remoteOk.warnings.length, 0);
  assert.ok(remoteOk.skills.some((s) => s.id === "gpu-bench"));
  assert.ok(remoteOk.mcpServers.some((m) => m.name === "sqlite-remote"));
  assert.ok(remoteOk.commands.some((c) => c.name === "gpu-bench" && c.source === "skill"));
  assert.ok(remoteOk.commands.some((c) => c.name === "mcp:sqlite-remote" && c.source === "mcp"));
  assert.ok(remoteOk.commands.some((c) => c.name === "review" && c.source === "builtin"));

  const remoteFail = await collectHostSlashCommands({
    userId: "user-ssh",
    host,
    provider: "codex",
    runRemoteFn: async () => ({
      ok: false,
      code: 255,
      signal: null,
      timedOut: false,
      stdout: "",
      stderr: "ssh timeout",
    }),
  });
  assert.equal(remoteFail.warnings[0], "ssh timeout");
  assert.ok(remoteFail.commands.some((c) => c.name === "compact" && c.source === "builtin"));
});

test("#206 GET /api/hosts/:id/slash-commands serves authenticated response and validates provider", async () => {
  const user = createUser({
    id: crypto.randomUUID(),
    username: "slash-user",
    passwordHash: hashPassword("Pass#123456"),
    role: "admin",
  });
  const token = createSessionToken(user.id);
  const host = insertHost(user.id, "local-slash-host", { name: "win", kind: "local" });

  const app = express();
  app.use((req, _res, next) => {
    const raw = req.headers.cookie || "";
    const parsed: Record<string, string> = {};
    for (const part of raw.split(";")) {
      const idx = part.indexOf("=");
      if (idx > 0) parsed[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
    req.cookies = parsed;
    next();
  });
  app.use("/api/hosts", slashCommandsRouter);
  const { server, url: baseUrl } = await listenOnEphemeralPort(() => createServer(app));

  try {
    const okRes = await fetch(`${baseUrl}/api/hosts/${host.id}/slash-commands?provider=codex`, {
      headers: { Cookie: `ch_session=${token}` },
    });
    assert.equal(okRes.status, 200);
    const body = (await okRes.json()) as { provider: string; commands: Array<{ name: string }> };
    assert.equal(body.provider, "codex");
    assert.ok(body.commands.some((c) => c.name === "review"));

    const badRes = await fetch(`${baseUrl}/api/hosts/${host.id}/slash-commands?provider=bogus`, {
      headers: { Cookie: `ch_session=${token}` },
    });
    assert.equal(badRes.status, 400);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
