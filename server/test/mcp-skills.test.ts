import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import test from "node:test";

import {
  deleteCodexMcpServer,
  parseCodexMcpServers,
  upsertCodexMcpServer,
} from "../src/mcpSkills/tomlMcp.ts";
import { SKILL_MAX_BYTES } from "../src/mcpSkills/skillsManager.ts";
import { prepareServerDist } from "./dist-fixture.ts";
import { ephemeralPort } from "./ephemeral-port.ts";

const repo = path.resolve(import.meta.dirname, "..", "..");

async function stopChild(child: ChildProcess | null): Promise<void> {
  if (!child) return;
  if (child.exitCode === null && child.signalCode === null) {
    child.stdin?.write("shutdown\n");
    let timer: ReturnType<typeof setTimeout>;
    await Promise.race([
      once(child, "exit"),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 3_000);
      }),
    ]);
    clearTimeout(timer!);
  }
  if (child.exitCode === null && child.signalCode === null) {
    child.kill();
    await once(child, "exit");
  }
}

async function waitForHealth(
  base: string,
  child: ChildProcess,
  getOutput: () => string,
): Promise<"ready" | "exited"> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (child.exitCode !== null || child.signalCode !== null) return "exited";
    try {
      const response = await fetch(`${base}/api/health`);
      if (response.ok) return "ready";
    } catch {
      /* not up yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(
    `server did not start (${base}, exit=${child.exitCode ?? "running"}): ${getOutput().slice(-2_000)}`,
  );
}

async function startServer(
  distDir: string,
  extraEnv: Record<string, string>,
  maxAttempts = 5,
): Promise<{ base: string; child: ChildProcess }> {
  let lastError: Error | null = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const port = await ephemeralPort();
    const base = `http://127.0.0.1:${port}`;
    const child = spawn(process.execPath, [path.join(distDir, "index.js")], {
      cwd: repo,
      env: {
        ...process.env,
        PORT: String(port),
        HOST: "127.0.0.1",
        CODEX_HUB_ALLOW_INITIAL_SETUP: "1",
        CODEX_HUB_CLAUDE_BIN: "",
        CODEX_HUB_AGY_BIN: "",
        ...extraEnv,
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    let childOutput = "";
    const appendOutput = (chunk: Buffer | string) => {
      childOutput = (childOutput + String(chunk)).slice(-4_000);
    };
    child.stdout?.on("data", appendOutput);
    child.stderr?.on("data", appendOutput);

    try {
      const state = await waitForHealth(base, child, () => childOutput);
      if (state === "ready") return { base, child };
      await new Promise((resolve) => setTimeout(resolve, 50));
      const portRace = /\b(?:EACCES|EADDRINUSE)\b/.test(childOutput);
      lastError = new Error(
        `server exited before ready on port ${port}: ${childOutput.slice(-2_000)}`,
      );
      if (portRace && attempt < maxAttempts) continue;
      throw lastError;
    } catch (error) {
      await stopChild(child);
      throw error;
    }
  }
  throw lastError ?? new Error("server did not start");
}

function tryCreateSymlink(target: string, linkPath: string, type: "file" | "dir"): boolean {
  try {
    fs.symlinkSync(target, linkPath, type === "dir" && process.platform === "win32" ? "junction" : type);
    return true;
  } catch {
    return false;
  }
}

test("TOML lossless updater preserves unrelated sections, comments, and unknown keys", () => {
  const original = [
    "# Top comment kept intact",
    'model = "gpt-5.4"',
    "",
    "[features]",
    "shell_snapshot = true",
    "",
    "[mcp_servers.alpha]",
    'command = "npx"',
    'args = ["-y", "@acme/alpha"]',
    "startup_timeout_sec = 45",
    "",
    "[mcp_servers.alpha.env]",
    'API_SECRET = "super-secret-alpha"',
    "",
    "[mcp_servers.beta]",
    'url = "https://beta.example.com/sse"',
    "",
    '[projects."/workspace/demo"]',
    'trust_level = "trusted"',
    "",
  ].join("\n");

  const parsed = parseCodexMcpServers(original);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0]?.name, "alpha");
  assert.equal(parsed[0]?.env.API_SECRET, "super-secret-alpha");
  assert.deepEqual(parsed[0]?.extraLines, ["startup_timeout_sec = 45"]);

  const updated = upsertCodexMcpServer(original, "alpha", {
    command: "node",
    args: ["server.js"],
    url: null,
    enabled: false,
    env: { API_SECRET: "super-secret-alpha", SECOND_KEY: "val-2" },
    headers: {},
    extraLines: parsed[0]!.extraLines,
  });

  assert.match(updated, /# Top comment kept intact/);
  assert.match(updated, /model = "gpt-5\.4"/);
  assert.match(updated, /\[features\]\nshell_snapshot = true/);
  assert.match(updated, /\[projects\."\/workspace\/demo"\]\ntrust_level = "trusted"/);
  assert.match(updated, /\[mcp_servers\.beta\]\nurl = "https:\/\/beta\.example\.com\/sse"/);
  assert.match(updated, /startup_timeout_sec = 45/);
  assert.match(updated, /enabled = false/);
  assert.match(updated, /API_SECRET = "super-secret-alpha"/);
  assert.match(updated, /SECOND_KEY = "val-2"/);

  const afterDelete = deleteCodexMcpServer(updated, "alpha");
  assert.equal(afterDelete.deleted, true);
  assert.doesNotMatch(afterDelete.nextText, /\[mcp_servers\.alpha/);
  assert.doesNotMatch(afterDelete.nextText, /super-secret-alpha/);
  assert.match(afterDelete.nextText, /\[mcp_servers\.beta\]/);
  assert.match(afterDelete.nextText, /\[features\]\nshell_snapshot = true/);
});

test("MCP & Skills HTTP API enforces secret masking, CSRF 403, symlink fence, and 64 KiB cap", async (t) => {
  const distDir = prepareServerDist();
  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), "codex-hub-mcp-skills-"));
  const dataDir = path.join(rootTmp, "data");
  const fakeHome = path.join(rootTmp, "home");
  const workspaceDir = path.join(rootTmp, "verified-workspace");
  const outsideDir = path.join(rootTmp, "outside-secret");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(fakeHome, ".codex"), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, ".agents", "skills", "global-helper"), { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, ".claude", "skills", "repo-lint"), { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const codexSecret = "CODEX_TOP_SECRET_999111";
  const claudeSecret = "CLAUDE_TOP_SECRET_888222";
  const headerSecret = "Bearer HEADER_SECRET_777333";

  const codexTomlPath = path.join(fakeHome, ".codex", "config.toml");
  fs.writeFileSync(
    codexTomlPath,
    [
      "# preserve me",
      'model = "gpt-5.4"',
      "",
      "[mcp_servers.docs]",
      'command = "npx"',
      'args = ["-y", "docs-mcp"]',
      "startup_timeout_sec = 30",
      "",
      "[mcp_servers.docs.env]",
      `DOCS_TOKEN = "${codexSecret}"`,
      "",
    ].join("\n"),
    "utf8",
  );

  const claudeJsonPath = path.join(fakeHome, ".claude.json");
  fs.writeFileSync(
    claudeJsonPath,
    JSON.stringify(
      {
        numStartups: 7,
        mcpServers: {
          remoteApi: {
            type: "http",
            url: "https://mcp.internal.example/v1",
            customFlag: "keep-me",
            env: { API_KEY: claudeSecret },
            headers: { Authorization: headerSecret },
          },
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  fs.writeFileSync(
    path.join(fakeHome, ".agents", "skills", "global-helper", "SKILL.md"),
    "---\nname: Global Helper\ndescription: Helps with global workflows\n---\n\n# Global Helper\n\nBody text here.\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(workspaceDir, ".claude", "skills", "repo-lint", "SKILL.md"),
    "---\nname: Repo Lint\ndescription: Project lint rules\n---\n\nRun lint checks before commit.\n",
    "utf8",
  );
  fs.writeFileSync(path.join(outsideDir, "SKILL.md"), "# Secret outside\n", "utf8");

  // Optional symlink fixture to prove escape attempts are ignored/rejected.
  const symlinkedSkillDir = path.join(fakeHome, ".agents", "skills", "escape-link");
  const createdDirLink = tryCreateSymlink(outsideDir, symlinkedSkillDir, "dir");

  let activeChild: ChildProcess | null = null;
  t.after(async () => {
    await stopChild(activeChild);
    try {
      fs.rmSync(rootTmp, { recursive: true, force: true });
    } catch {
      /* Windows handle cleanup */
    }
  });

  const started = await startServer(distDir, {
    CODEX_HUB_DATA: dataDir,
    CODEX_HUB_REMOTE_SECURITY_MODE: "remote-secure",
    CODEX_HUB_MCP_SKILLS_HOME: fakeHome,
  });
  activeChild = started.child;
  const base = started.base;

  const cookies = new Map<string, string>();
  function cookieHeader(): string {
    return [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  async function call(
    pathname: string,
    init: { method?: string; body?: unknown; csrf?: string | false } = {},
  ) {
    const headers: Record<string, string> = {};
    const c = cookieHeader();
    if (c) headers.cookie = c;
    if (init.body !== undefined) headers["content-type"] = "application/json";
    if (init.csrf !== false) {
      const token = init.csrf ?? cookies.get("ch_csrf");
      if (token) headers["x-csrf-token"] = token;
    }
    const response = await fetch(`${base}${pathname}`, {
      method: init.method ?? "GET",
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    for (const setCookie of response.headers.getSetCookie?.() ?? []) {
      const [pair] = setCookie.split(";");
      if (!pair) continue;
      const eq = pair.indexOf("=");
      if (eq > 0) cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
    const text = await response.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      /* keep raw text */
    }
    return { status: response.status, body, text, headers: response.headers };
  }

  // 1. Unauthenticated blocked
  assert.equal((await call("/api/mcp-skills/mcp")).status, 401);
  assert.equal((await call("/api/mcp-skills/skills")).status, 401);

  // 2. Setup admin & fetch CSRF token
  assert.equal(
    (
      await call("/api/auth/setup", {
        method: "POST",
        body: { username: "admin", password: "admin-password-123" },
        csrf: false,
      })
    ).status,
    200,
  );
  const csrfResp = await call("/api/auth/csrf");
  assert.equal(csrfResp.status, 200);
  const csrfToken = (csrfResp.body as { token: string }).token;
  assert.ok(csrfToken);

  // 3. GET /api/mcp-skills/mcp -> masked secrets, no raw home path, Cache-Control: no-store
  const mcpList = await call("/api/mcp-skills/mcp");
  assert.equal(mcpList.status, 200);
  assert.equal(mcpList.headers.get("cache-control"), "no-store");
  assert.ok(!mcpList.text.includes(codexSecret), "codex secret must never leak to browser");
  assert.ok(!mcpList.text.includes(claudeSecret), "claude secret must never leak to browser");
  assert.ok(!mcpList.text.includes(headerSecret), "header secret must never leak to browser");
  assert.ok(!mcpList.text.includes(fakeHome), "raw home path must never leak to browser");

  const listPayload = mcpList.body as {
    servers: Array<{
      id: string;
      name: string;
      source: string;
      sourceLabel: string;
      envKeys: Array<{ key: string; masked: string }>;
      headerKeys: Array<{ key: string; masked: string }>;
    }>;
  };
  assert.equal(listPayload.servers.length, 2);
  const docsServer = listPayload.servers.find((s) => s.id === "codex:docs");
  assert.ok(docsServer);
  assert.equal(docsServer.sourceLabel, "codex-global");
  assert.deepEqual(docsServer.envKeys, [{ key: "DOCS_TOKEN", masked: "••••" }]);

  const remoteServer = listPayload.servers.find((s) => s.id === "claude:remoteApi");
  assert.ok(remoteServer);
  assert.equal(remoteServer.sourceLabel, "claude-global");
  assert.deepEqual(remoteServer.envKeys, [{ key: "API_KEY", masked: "••••" }]);
  assert.deepEqual(remoteServer.headerKeys, [{ key: "Authorization", masked: "••••" }]);

  // 4. CSRF 403 enforced on write routes when token missing
  const noCsrf = await call("/api/mcp-skills/mcp/codex/docs", {
    method: "PUT",
    csrf: false,
    body: { command: "npx", args: ["-y", "docs-mcp@2"] },
  });
  assert.equal(noCsrf.status, 403);
  assert.equal((noCsrf.body as { code: string }).code, "csrf_token_invalid");

  // 5. Update Codex MCP non-secret fields + add new env key -> preserves original secret + unknown TOML fields
  const updateCodex = await call("/api/mcp-skills/mcp/codex/docs", {
    method: "PUT",
    csrf: csrfToken,
    body: {
      command: "npx",
      args: ["-y", "docs-mcp@latest"],
      enabled: false,
      keepEnvKeys: ["DOCS_TOKEN"],
      env: { DOCS_TOKEN: "••••", EXTRA_ENV: "extra-secret-456" },
    },
  });
  assert.equal(updateCodex.status, 200);
  assert.ok(!updateCodex.text.includes(codexSecret));
  assert.ok(!updateCodex.text.includes("extra-secret-456"));
  const diskToml = fs.readFileSync(codexTomlPath, "utf8");
  assert.match(diskToml, /# preserve me/);
  assert.match(diskToml, /model = "gpt-5\.4"/);
  assert.match(diskToml, /startup_timeout_sec = 30/);
  assert.match(diskToml, new RegExp(`DOCS_TOKEN = "${codexSecret}"`));
  assert.match(diskToml, /EXTRA_ENV = "extra-secret-456"/);
  assert.match(diskToml, /enabled = false/);

  // 6. Update Claude MCP -> preserves numStartups, customFlag, and untouched secrets
  const updateClaude = await call("/api/mcp-skills/mcp/claude/remoteApi", {
    method: "PUT",
    csrf: csrfToken,
    body: {
      transport: "http",
      url: "https://mcp.internal.example/v2",
      enabled: true,
      keepEnvKeys: ["API_KEY"],
      keepHeaderKeys: ["Authorization"],
    },
  });
  assert.equal(updateClaude.status, 200);
  const diskClaude = JSON.parse(fs.readFileSync(claudeJsonPath, "utf8")) as {
    numStartups: number;
    mcpServers: Record<string, Record<string, unknown>>;
  };
  assert.equal(diskClaude.numStartups, 7);
  assert.equal(diskClaude.mcpServers.remoteApi?.customFlag, "keep-me");
  assert.deepEqual(diskClaude.mcpServers.remoteApi?.env, { API_KEY: claudeSecret });
  assert.deepEqual(diskClaude.mcpServers.remoteApi?.headers, { Authorization: headerSecret });

  // 7. Delete Claude MCP
  const delClaude = await call("/api/mcp-skills/mcp/claude/remoteApi", {
    method: "DELETE",
    csrf: csrfToken,
  });
  assert.equal(delClaude.status, 200);
  const afterDelClaude = JSON.parse(fs.readFileSync(claudeJsonPath, "utf8")) as {
    numStartups: number;
    mcpServers: Record<string, unknown>;
  };
  assert.equal(afterDelClaude.numStartups, 7);
  assert.equal("remoteApi" in afterDelClaude.mcpServers, false);

  // 8. Skills: unverified workspacePath rejected
  const unverified = await call(
    `/api/mcp-skills/skills?workspacePath=${encodeURIComponent(workspaceDir)}`,
  );
  assert.equal(unverified.status, 403);

  // 9. Register and verify local Host + Workspace
  const ensureHost = await call("/api/hosts", {
    method: "POST",
    csrf: csrfToken,
    body: { name: "Local", kind: "local" },
  });
  assert.equal(ensureHost.status, 200);
  const hostId = (ensureHost.body as { host: { id: string } }).host.id;

  const createdWs = await call("/api/workspaces", {
    method: "POST",
    csrf: csrfToken,
    body: { hostId, cwd: workspaceDir, kind: "checkout" },
  });
  assert.equal(createdWs.status, 201);
  const workspaceId = (createdWs.body as { workspace: { id: string } }).workspace.id;

  const verifyWs = await call(`/api/workspaces/${workspaceId}/verify`, {
    method: "POST",
    csrf: csrfToken,
  });
  assert.equal(verifyWs.status, 200);

  // 10. List skills with verified workspacePath (symlinked skill must be excluded!)
  const skillsList = await call(
    `/api/mcp-skills/skills?workspacePath=${encodeURIComponent(workspaceDir)}`,
  );
  assert.equal(skillsList.status, 200);
  assert.equal(skillsList.headers.get("cache-control"), "no-store");
  assert.ok(!skillsList.text.includes(fakeHome));
  const skillsPayload = skillsList.body as {
    skills: Array<{ id: string; scope: string; source: string; name: string; enabled: boolean }>;
    workspaces: Array<{ id: string; label: string }>;
  };
  assert.ok(skillsPayload.skills.some((s) => s.scope === "global" && s.id === "global-helper"));
  assert.ok(skillsPayload.skills.some((s) => s.scope === "project" && s.id === "repo-lint"));
  assert.ok(!skillsPayload.skills.some((s) => s.id === "escape-link"));
  assert.ok(skillsPayload.workspaces.some((w) => w.id === workspaceId));

  // Direct read of symlinked skill must be rejected (403)
  if (createdDirLink) {
    const readLink = await call("/api/mcp-skills/skills/global/agents/escape-link");
    assert.equal(readLink.status, 403);
  }

  // Invalid / traversal skill ID must be rejected
  assert.equal((await call("/api/mcp-skills/skills/global/agents/Bad_Upper")).status, 400);
  assert.equal(
    (await call("/api/mcp-skills/skills/global/agents/..%2Foutside")).status,
    400,
  );

  // 11. Create, read, toggle enabled, reject > 64 KiB, and delete a skill
  const createSkill = await call("/api/mcp-skills/skills/project/agents/my-skill", {
    method: "PUT",
    csrf: csrfToken,
    body: {
      workspaceId,
      content: "---\nname: My Skill\ndescription: Custom skill\n---\n\nHello skill.\n",
      enabled: true,
    },
  });
  assert.equal(createSkill.status, 200);
  assert.equal((createSkill.body as { skill: { name: string } }).skill.name, "My Skill");

  const readSkill = await call(
    `/api/mcp-skills/skills/project/agents/my-skill?workspaceId=${encodeURIComponent(workspaceId)}`,
  );
  assert.equal(readSkill.status, 200);
  assert.match((readSkill.body as { skill: { content: string } }).skill.content, /Hello skill\./);

  const disableSkill = await call("/api/mcp-skills/skills/project/agents/my-skill", {
    method: "PUT",
    csrf: csrfToken,
    body: { workspaceId, enabled: false },
  });
  assert.equal(disableSkill.status, 200);
  assert.equal((disableSkill.body as { skill: { enabled: boolean } }).skill.enabled, false);
  assert.equal(
    fs.existsSync(path.join(workspaceDir, ".agents", "skills", "my-skill", ".sovrel-disabled")),
    true,
  );

  const oversizedSkill = await call("/api/mcp-skills/skills/project/agents/my-skill", {
    method: "PUT",
    csrf: csrfToken,
    body: {
      workspaceId,
      content: "x".repeat(SKILL_MAX_BYTES + 1),
    },
  });
  assert.equal(oversizedSkill.status, 413);
  assert.equal((oversizedSkill.body as { code: string }).code, "payload_too_large");

  const delSkill = await call(
    `/api/mcp-skills/skills/project/agents/my-skill?workspaceId=${encodeURIComponent(workspaceId)}`,
    { method: "DELETE", csrf: csrfToken },
  );
  assert.equal(delSkill.status, 200);
  assert.equal(
    fs.existsSync(path.join(workspaceDir, ".agents", "skills", "my-skill")),
    false,
  );
});
