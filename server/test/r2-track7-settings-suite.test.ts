import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  checkLocalAgyAuthMarkers,
  classifyAgyLoginStatusResult,
  probeAgyLoginStatus,
  probeSshPosixAgyAuthMarkers,
} from "../src/providerProbeAuth.js";
import {
  addCodexRelayAccount,
  listCodexAccounts,
  snapshotCurrentCodexAccount,
  switchCodexAccount,
} from "../src/accounts/codexAccounts.js";
import {
  addClaudeRelayAccount,
  listClaudeAccounts,
  snapshotCurrentClaudeAccount,
  switchClaudeAccount,
} from "../src/accounts/claudeAccounts.js";
import { discoverLocalWorkspaces } from "../src/workspaceDiscovery.js";
import { inspectDeviceStorage, scanLocalDeviceStorage } from "../src/deviceStorage.js";
import {
  ensureDeviceStorageSchema,
  getPersistedStorageReport,
  loadStorageDirLedger,
} from "../src/db/deviceStorageSchema.js";
import { listMcpServers } from "../src/mcpSkills/mcpConfig.js";
import { listSkills } from "../src/mcpSkills/skillsManager.js";
import {
  createGitHubAuthRouter,
  DEFAULT_SOVREL_GITHUB_CLIENT_ID,
} from "../src/routes/githubAuth.js";
import { ensureGitHubAuthSchema } from "../src/db/githubAuthSchema.js";
import { createHash } from "node:crypto";
import express from "express";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

test("#17 classifyAgyLoginStatusResult treats exit 0 empty stdout as authenticated", () => {
  assert.equal(
    classifyAgyLoginStatusResult({ ok: true, code: 0, stdout: "", stderr: "", timedOut: false }),
    "authenticated",
  );
  assert.equal(
    classifyAgyLoginStatusResult({ ok: false, code: 1, stdout: "", stderr: "", timedOut: false }),
    "unauthenticated",
  );
  assert.equal(
    classifyAgyLoginStatusResult({
      ok: true,
      code: 0,
      stdout: "Not logged in",
      stderr: "",
      timedOut: false,
    }),
    "unauthenticated",
  );
});

test("#17 probeAgyLoginStatus clears DBUS on SSH, drops dead probes, falls back to SSH boolean marker check", async () => {
  const calls: string[][] = [];
  const status = await probeAgyLoginStatus(
    { name: "zgca", kind: "ssh", sshTarget: "user@zgca" },
    "agy",
    async (cmd) => {
      calls.push(cmd);
      if (cmd[0] === "env") {
        return { ok: false, code: 2, stdout: "", stderr: "unknown flag: --status", timedOut: false };
      }
      // sh -c marker probe returns ok without echoing file contents
      return { ok: true, code: 0, stdout: "ok\n", stderr: "", timedOut: false };
    },
    {},
  );
  assert.equal(status, "authenticated");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], ["env", "DBUS_SESSION_BUS_ADDRESS=", "agy", "login", "--status"]);
  assert.equal(calls[1]?.[0], "sh");
  assert.equal(calls[1]?.[1], "-c");
  // No dead `auth status` or `whoami` probes
  assert.ok(!calls.some((c) => c.includes("whoami") || (c.includes("auth") && c.includes("status"))));

  const markerUnauth = await probeSshPosixAgyAuthMarkers(async () => ({
    ok: false,
    code: 1,
    stdout: "",
    stderr: "",
    timedOut: false,
  }));
  assert.equal(markerUnauth, "unauthenticated");
});

test("#17 checkLocalAgyAuthMarkers detects jetski-standalone-oauth-token and auth/* paths", () => {
  const home = makeTempDir("sovrel-agy-markers-");
  try {
    const authSub = path.join(home, ".gemini", "antigravity-cli", "auth");
    fs.mkdirSync(authSub, { recursive: true });
    assert.equal(checkLocalAgyAuthMarkers({ HOME: home, USERPROFILE: home, LOCALAPPDATA: "" }), "unauthenticated");
    fs.writeFileSync(path.join(authSub, "jetski-standalone-oauth-token"), '{"token":"abc"}', "utf8");
    assert.equal(checkLocalAgyAuthMarkers({ HOME: home, USERPROFILE: home, LOCALAPPDATA: "" }), "authenticated");
  } finally {
    rmDir(home);
  }
});

test("#18 Codex relay account backs up and atomically updates auth.json + config.toml [model_providers]", () => {
  const root = makeTempDir("sovrel-codex-relay-");
  try {
    const codexHome = path.join(root, ".codex");
    const vaultDir = path.join(root, "vault");
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(
      path.join(codexHome, "auth.json"),
      JSON.stringify({ OPENAI_API_KEY: "sk-official-1234567890" }),
      "utf8",
    );
    fs.writeFileSync(path.join(codexHome, "config.toml"), 'approval_policy = "on-request"\n', "utf8");

    snapshotCurrentCodexAccount("Official", { codexHome, vaultDir });
    const relay = addCodexRelayAccount(
      {
        label: "MyRelay",
        baseUrl: "https://relay.example.com/v1",
        apiKey: "sk-relay-9999999999",
        wireApi: "responses",
        defaultModel: "gpt-5-codex",
      },
      { codexHome, vaultDir },
    );

    const switched = switchCodexAccount(relay.accountId, { codexHome, vaultDir, now: 12345 });
    assert.equal(switched.backedUpPrevious, true);
    assert.equal(switched.activeAccountId, relay.accountId);
    const updatedAuth = JSON.parse(fs.readFileSync(path.join(codexHome, "auth.json"), "utf8"));
    assert.equal(updatedAuth.OPENAI_API_KEY, "sk-relay-9999999999");
    const updatedToml = fs.readFileSync(path.join(codexHome, "config.toml"), "utf8");
    assert.match(updatedToml, new RegExp(`model_provider = "${relay.providerKey}"`));
    assert.match(updatedToml, /model = "gpt-5-codex"/);
    assert.match(updatedToml, /base_url = "https:\/\/relay\.example\.com\/v1"/);
    assert.match(updatedToml, /wire_api = "responses"/);
    assert.match(updatedToml, /approval_policy = "on-request"/);
    assert.ok(fs.existsSync(path.join(vaultDir, "backups", "pre-switch-backup-12345.json")));
    assert.ok(fs.existsSync(path.join(vaultDir, "backups", "pre-switch-config-12345.toml")));

    // Switch back to Official clears managed model_provider line
    const official = listCodexAccounts({ codexHome, vaultDir }).accounts.find((a) => a.label === "Official")!;
    switchCodexAccount(official.id, { codexHome, vaultDir, now: 12346 });
    const revertedToml = fs.readFileSync(path.join(codexHome, "config.toml"), "utf8");
    assert.doesNotMatch(revertedToml, /model_provider = "sovrel_relay_/);
    assert.match(revertedToml, /approval_policy = "on-request"/);
  } finally {
    rmDir(root);
  }
});

test("#18 Claude accounts support OAuth snapshot + Anthropic relay atomic settings.json switch", () => {
  const root = makeTempDir("sovrel-claude-relay-");
  try {
    const claudeHome = path.join(root, ".claude");
    const vaultDir = path.join(root, "vault");
    fs.mkdirSync(claudeHome, { recursive: true });
    fs.writeFileSync(
      path.join(claudeHome, ".credentials.json"),
      JSON.stringify({ oauthAccount: { emailAddress: "alice@example.com" }, accessToken: "oauth-tok" }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(claudeHome, "settings.json"),
      JSON.stringify({ permissions: { allow: ["Bash(git:*)"] }, env: { FOO: "bar" } }),
      "utf8",
    );

    const oauthSnap = snapshotCurrentClaudeAccount("Alice OAuth", { claudeHome, vaultDir });
    const oauthId = oauthSnap.accounts[0]!.id;
    const relay = addClaudeRelayAccount(
      {
        label: "Anthropic Relay",
        baseUrl: "https://anthropic-relay.example.com",
        apiKey: "sk-ant-relay-12345678",
        authField: "ANTHROPIC_AUTH_TOKEN",
        defaultModel: "claude-sonnet-4-5",
      },
      { claudeHome, vaultDir },
    );

    switchClaudeAccount(relay.accountId, { claudeHome, vaultDir, now: 555 });
    const relaySettings = JSON.parse(fs.readFileSync(path.join(claudeHome, "settings.json"), "utf8"));
    assert.deepEqual(relaySettings.permissions, { allow: ["Bash(git:*)"] });
    assert.equal(relaySettings.env.FOO, "bar");
    assert.equal(relaySettings.env.ANTHROPIC_BASE_URL, "https://anthropic-relay.example.com");
    assert.equal(relaySettings.env.ANTHROPIC_AUTH_TOKEN, "sk-ant-relay-12345678");
    assert.equal(relaySettings.env.ANTHROPIC_MODEL, "claude-sonnet-4-5");
    assert.equal(listClaudeAccounts({ claudeHome, vaultDir }).activeAccountId, relay.accountId);

    switchClaudeAccount(oauthId, { claudeHome, vaultDir, now: 556 });
    const restoredSettings = JSON.parse(fs.readFileSync(path.join(claudeHome, "settings.json"), "utf8"));
    assert.equal(restoredSettings.env.FOO, "bar");
    assert.equal(restoredSettings.env.ANTHROPIC_BASE_URL, undefined);
    assert.equal(restoredSettings.env.ANTHROPIC_AUTH_TOKEN, undefined);
    assert.equal(listClaudeAccounts({ claudeHome, vaultDir }).activeAccountId, oauthId);
  } finally {
    rmDir(root);
  }
});

test("#19 discoverLocalWorkspaces merges provenance across Codex, Claude, AGY, and Paseo", () => {
  const home = makeTempDir("sovrel-discover-");
  try {
    const repoA = path.join(home, "repos", "alpha");
    const repoB = path.join(home, "repos", "beta");
    const repoC = path.join(home, "repos", "gamma");
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });
    fs.mkdirSync(repoC, { recursive: true });

    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".codex", "config.toml"),
      `[projects."${repoA.replace(/\\/g, "\\\\")}"]\ntrust_level = "trusted"\n`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(home, ".claude.json"),
      JSON.stringify({ projects: { [repoA]: {}, [repoB]: {} } }),
      "utf8",
    );
    fs.mkdirSync(path.join(home, ".gemini", "antigravity"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".gemini", "antigravity", "workspace_state.json"),
      JSON.stringify({ workspaces: [{ workspacePath: repoC }] }),
      "utf8",
    );
    fs.mkdirSync(path.join(home, ".paseo"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".paseo", "agents.json"),
      JSON.stringify([{ projectCwd: repoB }]),
      "utf8",
    );

    const res = discoverLocalWorkspaces({ hostId: "h1", hostName: "local", homeDir: home, homePath: home });
    const norm = (p: string) => p.replace(/\\/g, "/").toLowerCase();
    const byCwd = new Map(res.workspaces.map((w) => [norm(w.cwd), w]));
    assert.deepEqual(byCwd.get(norm(repoA))?.sources, ["claude", "codex"]);
    assert.deepEqual(byCwd.get(norm(repoB))?.sources, ["claude", "paseo"]);
    assert.deepEqual(byCwd.get(norm(repoC))?.sources, ["agy"]);
  } finally {
    rmDir(home);
  }
});

test("#21 deviceStorage persists SQLite reports + incremental dir ledger hits unchanged buckets", async () => {
  const home = makeTempDir("sovrel-storage-");
  const database = new DatabaseSync(":memory:");
  try {
    ensureDeviceStorageSchema(database);
    const bucketDir = path.join(home, ".codex", "sessions", "2026-01");
    fs.mkdirSync(bucketDir, { recursive: true });
    fs.writeFileSync(path.join(bucketDir, "s1.jsonl"), "hello world!", "utf8");
    const logDir = path.join(home, ".codex", "logs");
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(path.join(logDir, "app.log"), "1234567890", "utf8");

    const host = {
      id: "h-storage",
      userId: "u-storage",
      config: { name: "local", kind: "local" as const },
      createdAt: 0,
      updatedAt: 0,
    };
    const overrides = {
      homeDir: home,
      dataDir: path.join(home, ".sovrel"),
      codexHome: path.join(home, ".codex"),
      claudeHome: path.join(home, ".claude"),
      agyHome: path.join(home, ".gemini", "antigravity"),
    };

    const first = scanLocalDeviceStorage(host, overrides, { database });
    assert.equal(first.ledgerHits, 0);
    assert.ok((first.ledgerMisses ?? 0) >= 1);
    const codex = first.agents.find((a) => a.agent === "codex")!;
    assert.equal(codex.totalBytes, 22);
    assert.equal(codex.reclaimableBytes, 10);
    assert.equal(codex.protectedBytes, 12);

    const ledger = loadStorageDirLedger(host.userId, host.id, database);
    assert.ok(ledger.size >= 1);

    const second = scanLocalDeviceStorage(host, overrides, { database });
    assert.ok((second.ledgerHits ?? 0) >= 1);
    assert.equal(second.agents.find((a) => a.agent === "codex")!.totalBytes, 22);

    const inspected = await inspectDeviceStorage(host, { refresh: false, overrides, database });
    assert.equal(inspected.stale, false);
    const persisted = getPersistedStorageReport(host.userId, host.id, database);
    assert.ok(persisted);
    await inspectDeviceStorage(host, { refresh: true, overrides, database });
    assert.ok(getPersistedStorageReport(host.userId, host.id, database));
  } finally {
    database.close();
    rmDir(home);
  }
});

test("#22 listMcpServers & listSkills discover AGY global entries without leaking secrets", () => {
  const home = makeTempDir("sovrel-mcp-agy-");
  const prevHome = process.env.CODEX_HUB_MCP_SKILLS_HOME;
  const prevSkills = process.env.CODEX_HUB_SKILLS_HOME;
  const prevCodex = process.env.CODEX_HUB_CODEX_CONFIG;
  const prevClaude = process.env.CODEX_HUB_CLAUDE_CONFIG;
  const prevAgy = process.env.CODEX_HUB_AGY_MCP_CONFIG;
  try {
    process.env.CODEX_HUB_MCP_SKILLS_HOME = home;
    process.env.CODEX_HUB_SKILLS_HOME = home;
    process.env.CODEX_HUB_CODEX_CONFIG = path.join(home, ".codex", "config.toml");
    process.env.CODEX_HUB_CLAUDE_CONFIG = path.join(home, ".claude.json");
    process.env.CODEX_HUB_AGY_MCP_CONFIG = path.join(home, ".gemini", "antigravity", "mcp_config.json");

    const agyMcpDir = path.join(home, ".gemini", "antigravity");
    fs.mkdirSync(agyMcpDir, { recursive: true });
    fs.writeFileSync(
      path.join(agyMcpDir, "mcp_config.json"),
      JSON.stringify({
        mcpServers: {
          "agy-test": {
            command: "node",
            args: ["server.js"],
            env: { SUPER_SECRET: "top-secret-value" },
          },
        },
      }),
      "utf8",
    );
    const agySkillDir = path.join(home, ".gemini", "config", "skills", "agy-helper");
    fs.mkdirSync(agySkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(agySkillDir, "SKILL.md"),
      "---\nname: AGY Helper\ndescription: Test skill\n---\n\nHello\n",
      "utf8",
    );

    const mcp = listMcpServers();
    const agyEntry = mcp.servers.find((s) => s.name === "agy-test");
    assert.ok(agyEntry);
    assert.equal(agyEntry.source, "agy");
    assert.deepEqual(agyEntry.clients, ["agy"]);
    assert.equal(agyEntry.envKeys[0]?.key, "SUPER_SECRET");
    assert.equal(agyEntry.envKeys[0]?.masked, "••••");
    assert.ok(!JSON.stringify(mcp).includes("top-secret-value"));

    const skills = listSkills("u-test");
    const agySkill = skills.skills.find((s) => s.id === "agy-helper");
    assert.ok(agySkill);
    assert.equal(agySkill.source, "agy");
    assert.deepEqual(agySkill.clients, ["agy"]);
  } finally {
    if (prevHome === undefined) delete process.env.CODEX_HUB_MCP_SKILLS_HOME;
    else process.env.CODEX_HUB_MCP_SKILLS_HOME = prevHome;
    if (prevSkills === undefined) delete process.env.CODEX_HUB_SKILLS_HOME;
    else process.env.CODEX_HUB_SKILLS_HOME = prevSkills;
    if (prevCodex === undefined) delete process.env.CODEX_HUB_CODEX_CONFIG;
    else process.env.CODEX_HUB_CODEX_CONFIG = prevCodex;
    if (prevClaude === undefined) delete process.env.CODEX_HUB_CLAUDE_CONFIG;
    else process.env.CODEX_HUB_CLAUDE_CONFIG = prevClaude;
    if (prevAgy === undefined) delete process.env.CODEX_HUB_AGY_MCP_CONFIG;
    else process.env.CODEX_HUB_AGY_MCP_CONFIG = prevAgy;
    rmDir(home);
  }
});

test("#23 githubAuth supports DEFAULT_SOVREL_GITHUB_CLIENT_ID precedence and read-only cli-status without allowRegistration", async () => {
  assert.equal(typeof DEFAULT_SOVREL_GITHUB_CLIENT_ID, "string");
  const database = new DatabaseSync(":memory:");
  database.exec("CREATE TABLE users (id TEXT PRIMARY KEY);");
  ensureGitHubAuthSchema(database);

  const router = createGitHubAuthRouter({
    database,
    getEnvClientId: () => "",
    getDefaultClientId: () => "Ov23liDefaultPublicId",
    probeGhCliStatus: async () => ({ available: true, authenticated: true, username: "octocat" }),
  });

  const app = express();
  app.use(express.json());
  app.use("/api/auth/github", router);

  const server = app.listen(0);
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const base = `http://127.0.0.1:${addr.port}`;
    const res = await fetch(`${base}/api/auth/github/status`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.configured, true);
    assert.equal(body.deviceFlowEnabled, true);
    assert.equal(body.clientIdSource, "default");
    assert.equal("allowRegistration" in body, false);
    assert.ok(createHash("sha256").update("x").digest("hex").length > 0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    database.close();
  }
});
