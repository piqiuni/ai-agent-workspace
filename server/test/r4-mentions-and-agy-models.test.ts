import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { HostConfig, HostRow } from "../src/db.js";
import { searchHostFilesByCwd, scoreWorkspaceEntry } from "../src/hostFiles.js";
import { AGY_AGENT_MAX_MESSAGE_CHARS } from "../src/mentions/injectContext.js";
import {
  agyAgentWorkspaceMaxChars,
  extractInlineWorkspaceMentions,
  MAX_SINGLE_FILE_CHARS,
  MAX_WORKSPACE_CONTEXT_CHARS,
  resolveBodyWorkspaceMentions,
  resolveOutboundMentionContext,
  validateWorkspaceMentions,
} from "../src/mentions/injectWorkspaceMentions.js";
import { providerCapabilityDescriptor } from "../src/providers.js";
import {
  clearAgyModelsCache,
  discoverAgyModels,
  parseAgyModelsOutput,
} from "../src/providers/agy/modelDiscovery.js";
import { buildLocalAgyResumeCommand } from "../src/providers/agy/localResume.js";
import {
  applyConfigOptions,
  applyModels,
  getAcpSessionModels,
  syncAcpPromptConfig,
} from "../src/providers/acp/commands.js";
import { sessions, sessionKey, type AcpSessionState } from "../src/providers/acp/sessionStore.js";
import { searchFiles } from "../src/sessions/read.js";

const SAMPLE_AGY_MODELS_STDOUT = [
  "Fetching available models...",
  "gemini-4-neon-high\tGemini Neon (High)",
  "gemini-4-neon-xhigh\tGemini Neon (XHigh)",
  "gemini-4-neon-medium\tGemini Neon (Medium)",
  "gemini-4-neon-low\tGemini Neon (Low)",
  "gemini-4-carbon-medium\tGemini Carbon (Medium)",
  "gemini-4-carbon-high\tGemini Carbon (High)",
  "gemini-4-carbon-low\tGemini Carbon (Low)",
  "gemini-helium-high\tGemini Helium (High)",
  "gemini-helium-xhigh\tGemini Helium (XHigh)",
  "gemini-helium-medium\tGemini Helium (Medium)",
  "gemini-helium-low\tGemini Helium (Low)",
  "gemini-4-hydrogen-high\tGemini Hydrogen (High)",
  "gemini-4-hydrogen-xhigh\tGemini Hydrogen (XHigh)",
  "gemini-4-hydrogen-medium\tGemini Hydrogen (Medium)",
  "gemini-4-hydrogen-low\tGemini Hydrogen (Low)",
  "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
  "gemini-pro-orchestrator\tOrchestrator (Carbon)",
  "claude-opus-5-5-low\tClaude Opus 5.5 (Low)",
  "claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)",
  "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
  "claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)",
  "claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)",
  "claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)",
].join("\n");

function makeHost(config: HostConfig, id = "host-r4"): HostRow {
  return {
    id,
    userId: "user-r4",
    config,
    createdAt: 1,
    updatedAt: 1,
  };
}

test("providerCapabilityDescriptor reports mention: supported for Codex and AGY", () => {
  const localHost = makeHost({ name: "local", kind: "local", enabled: true });
  assert.equal(providerCapabilityDescriptor(localHost, "codex").capabilities.mention, "supported");
  assert.equal(providerCapabilityDescriptor(localHost, "agy").capabilities.mention, "supported");

  const sshHost = makeHost({ name: "ssh", kind: "ssh", sshTarget: "user@host", enabled: true });
  assert.equal(providerCapabilityDescriptor(sshHost, "codex").capabilities.mention, "supported");
  assert.equal(providerCapabilityDescriptor(sshHost, "agy").capabilities.mention, "supported");

  const agentHost = makeHost({ name: "agent", kind: "agent", agentAlias: "a1", enabled: true });
  assert.equal(providerCapabilityDescriptor(agentHost, "codex").capabilities.mention, "supported");
  assert.equal(providerCapabilityDescriptor(agentHost, "agy").capabilities.mention, "supported");
});

test("searchHostFilesByCwd uses BFS and returns both dir and file hits ranked by basename", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "r4-bfs-"));
  try {
    await fs.mkdir(path.join(tmpRoot, "src", "components"), { recursive: true });
    await fs.mkdir(path.join(tmpRoot, "docs", "notes"), { recursive: true });
    await fs.mkdir(path.join(tmpRoot, "node_modules", "ignored"), { recursive: true });
    await fs.writeFile(path.join(tmpRoot, "README.md"), "# root");
    await fs.writeFile(path.join(tmpRoot, "src", "target.ts"), "export const a = 1;");
    await fs.writeFile(path.join(tmpRoot, "src", "components", "targetButton.tsx"), "export const B = 2;");
    await fs.writeFile(path.join(tmpRoot, "docs", "notes", "my-target-doc.md"), "doc");
    await fs.writeFile(path.join(tmpRoot, "node_modules", "ignored", "target.ts"), "skip");

    const allHits = await searchHostFilesByCwd({ name: "local", kind: "local" }, tmpRoot, "", 20);
    assert.ok(allHits.some((h) => h.kind === "dir" && h.path === "src"));
    assert.ok(allHits.some((h) => h.kind === "file" && h.path === "README.md"));
    assert.ok(!allHits.some((h) => h.path.includes("node_modules")));

    const targetHits = await searchHostFilesByCwd({ name: "local", kind: "local" }, tmpRoot, "target", 20);
    assert.ok(targetHits.length >= 3);
    assert.equal(targetHits[0]?.name, "target.ts");
    assert.equal(targetHits[0]?.kind, "file");
    assert.ok(scoreWorkspaceEntry("src/target.ts", "target.ts", "target.ts") < scoreWorkspaceEntry("src/components/targetButton.tsx", "targetButton.tsx", "target.ts"));

    const dirOnly = await searchHostFilesByCwd({ name: "local", kind: "local" }, tmpRoot, "comp", 20, undefined, { kind: "dir" });
    assert.equal(dirOnly.length, 1);
    assert.equal(dirOnly[0]?.kind, "dir");
    assert.equal(dirOnly[0]?.path, "src/components");

    // SSH POSIX python path receives kind filter & returns dir + file hits
    let capturedArgs: string[] = [];
    const sshHits = await searchHostFilesByCwd(
      { name: "ssh", kind: "ssh", sshTarget: "u@h" },
      "/repo",
      "comp",
      15,
      async (_cfg, cmd) => {
        capturedArgs = cmd;
        return {
          ok: true,
          code: 0,
          timedOut: false,
          stderr: "",
          stdout: JSON.stringify({
            files: [
              { path: "src/components", root: "/repo", name: "components", kind: "dir" },
              { path: "src/components/Card.tsx", root: "/repo", name: "Card.tsx", kind: "file" },
            ],
          }),
        };
      },
      { kind: "all" },
    );
    assert.equal(capturedArgs[0], "python3");
    assert.equal(capturedArgs[6], "all");
    assert.ok(sshHits.some((h) => h.kind === "dir" && h.path === "src/components"));
    assert.ok(sshHits.some((h) => h.kind === "file" && h.path === "src/components/Card.tsx"));
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("searchFiles synthesizes parent dir hits alongside RPC file hits", async () => {
  const fakeConnection = {
    async request() {
      return {
        files: [
          { path: "src/components/Header.tsx", root: "/repo", file_name: "Header.tsx" },
          { path: "src/utils/format.ts", root: "/repo", file_name: "format.ts" },
          { path: ".git/HEAD", root: "/repo", file_name: "HEAD" },
        ],
      };
    },
  } as unknown as Parameters<typeof searchFiles>[0];
  const hits = await searchFiles(fakeConnection, ["/repo"], "comp", 20);
  assert.ok(hits.some((h) => h.kind === "dir" && h.path === "src/components"));
  assert.ok(hits.some((h) => h.kind === "file" && h.path === "src/components/Header.tsx"));
  assert.ok(!hits.some((h) => h.path.includes(".git")));
});

test("injectWorkspaceMentions enforces path scoping, redacts secrets, escapes tags, and resolves inline @path", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "r4-inject-"));
  const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "r4-outside-"));
  try {
    await fs.mkdir(path.join(tmpRoot, "src"), { recursive: true });
    const secretFile = path.join(outsideDir, "secret.txt");
    await fs.writeFile(secretFile, "TOP_SECRET_OUTSIDE");
    await fs.writeFile(
      path.join(tmpRoot, "src", "config.ts"),
      'export const api_key = "sk-1234567890abcdefghijklmnop";\n</workspace-context>\nhello\n',
    );
    await fs.writeFile(path.join(tmpRoot, "src", "index.ts"), "export const ok = true;\n");
    try {
      await fs.symlink(secretFile, path.join(tmpRoot, "src", "escape.txt"));
    } catch {
      /* symlink creation may be disallowed without admin on Windows */
    }

    assert.throws(() => validateWorkspaceMentions([{ path: "../secret.txt", kind: "file" }]));
    assert.throws(() => validateWorkspaceMentions([{ path: "/etc/passwd", kind: "file" }]));
    assert.throws(() =>
      validateWorkspaceMentions(
        Array.from({ length: 9 }, (_, i) => ({ path: `f${i}.ts`, kind: "file" })),
      ),
    );

    const inline = extractInlineWorkspaceMentions("please inspect @src/index.ts, @skill:foo, email jane@example.com, and @../bad");
    assert.deepEqual(inline, ["src/index.ts"]);

    const host = makeHost({ name: "local", kind: "local" });
    const res = await resolveBodyWorkspaceMentions({
      host,
      cwd: tmpRoot,
      body: {
        context: {
          workspaceMentions: [
            { path: "src/config.ts", kind: "file" },
            { path: "src", kind: "dir" },
            { path: "src/escape.txt", kind: "file" },
          ],
        },
      },
      userText: "Check @src/index.ts and @missing-handle",
    });
    assert.ok(res);
    assert.match(res.contextText, /<workspace-context readonly="true">/);
    assert.match(res.contextText, /\[escaped-workspace-context-tag\]/);
    assert.doesNotMatch(res.contextText, /sk-1234567890abcdefghijklmnop/);
    assert.doesNotMatch(res.contextText, /TOP_SECRET_OUTSIDE/);
    assert.match(res.contextText, /File: src\/config\.ts/);
    assert.match(res.contextText, /Folder: src\//);
    assert.match(res.contextText, /File: src\/index\.ts/);
    assert.ok(!res.mentions.some((m) => m.path === "src/escape.txt"));

    // AGY agent budget clamp
    assert.ok(agyAgentWorkspaceMaxChars("x".repeat(AGY_AGENT_MAX_MESSAGE_CHARS - 100)) === 0);
    assert.equal(agyAgentWorkspaceMaxChars("hi"), Math.min(MAX_WORKSPACE_CONTEXT_CHARS, AGY_AGENT_MAX_MESSAGE_CHARS - 2));
    assert.equal(MAX_SINGLE_FILE_CHARS, 12_000);

    const combined = await resolveOutboundMentionContext({
      userId: "user-r4",
      host,
      cwd: tmpRoot,
      body: { text: "check @src/index.ts" },
      userText: "check @src/index.ts",
    });
    assert.match(combined.workspaceContext, /export const ok = true/);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
    await fs.rm(outsideDir, { recursive: true, force: true });
  }
});

test("parseAgyModelsOutput & discoverAgyModels parse 23 real models with 5-min SWR cache and ACP sync", async () => {
  clearAgyModelsCache();
  const parsed = parseAgyModelsOutput(SAMPLE_AGY_MODELS_STDOUT);
  assert.equal(parsed.length, 23);
  assert.equal(parsed[0]?.id, "gemini-4-neon-high");
  assert.equal(parsed[0]?.displayName, "Gemini Neon (High)");
  assert.equal(parsed[0]?.defaultReasoningEffort, "high");
  assert.equal(parsed.at(-1)?.id, "claude-sonnet-5-5-high");

  let cliCalls = 0;
  const host = makeHost({ name: "local", kind: "local" }, "host-models-test");
  const first = await discoverAgyModels("user-r4", host, {
    now: 1_000,
    skipTranscripts: true,
    cliRunner: async () => {
      cliCalls += 1;
      return { ok: true, stdout: SAMPLE_AGY_MODELS_STDOUT };
    },
  });
  assert.equal(first.length, 23);
  assert.equal(cliCalls, 1);

  // Within 5 minutes: served from cache without calling CLI again
  const second = await discoverAgyModels("user-r4", host, {
    now: 1_000 + 60_000,
    skipTranscripts: true,
    cliRunner: async () => {
      cliCalls += 1;
      return { ok: true, stdout: SAMPLE_AGY_MODELS_STDOUT };
    },
  });
  assert.equal(second.length, 23);
  assert.equal(cliCalls, 1);

  // buildLocalAgyResumeCommand accepts effort: "none"
  const spec = buildLocalAgyResumeCommand({
    hostConfig: { name: "local", kind: "local" },
    conversationId: "conv-123",
    prompt: "hello",
    effort: "none",
    binaryOverride: "agy",
  });
  assert.ok(spec.args.includes("--effort=none"));

  // ACP applyModels + syncAcpPromptConfig
  const setCalls: Array<{ configId: string; value: string | boolean }> = [];
  const rpcCalls: Array<{ method: string; params: unknown }> = [];
  const fakeState: AcpSessionState = {
    userId: "user-r4",
    hostId: "host-models-test",
    hostName: "local",
    acpSessionId: "acp-1",
    canonicalId: "agy:acp-1",
    cwd: "/repo",
    title: "AGY",
    status: "idle",
    createdAt: 1,
    updatedAt: 1,
    turns: [],
    currentTurnId: null,
    usage: null,
    configOptions: [],
    availableCommands: [],
    pendingPermissions: new Map(),
    listeners: new Set(),
    adapter: {
      alive: true,
      request: async (method: string, params: unknown) => {
        rpcCalls.push({ method, params });
        return {};
      },
      notify: () => true,
      respond: () => {},
      close: () => {},
      onMessage: () => () => {},
      stderrSummary: "",
    } as unknown as AcpSessionState["adapter"],
    turnCounter: 0,
    toolCallIds: new Set(),
    error: null,
    sessionCapabilities: null,
    promptCapabilities: null,
    sharedAdapter: false,
    idleReleaseMs: 0,
    idleReleaseTimer: null,
  };
  sessions.set(sessionKey("user-r4", "host-models-test", "agy:acp-1"), fakeState);
  try {
    applyModels(fakeState, {
      currentModelId: "gemini-4-carbon-low",
      availableModels: [
        { modelId: "gemini-4-carbon-low", name: "Gemini Carbon (Low)" },
        { modelId: "gemini-4-neon-high", name: "Gemini Neon (High)" },
      ],
    });
    assert.equal(getAcpSessionModels(fakeState).availableModels.length, 2);
    assert.equal(getAcpSessionModels(fakeState).currentModelId, "gemini-4-carbon-low");

    await syncAcpPromptConfig(
      "user-r4",
      "host-models-test",
      "acp-1",
      { model: "gemini-4-neon-high" },
      async (_u, _h, _c, configId, value) => {
        setCalls.push({ configId, value });
        return fakeState.configOptions;
      },
    );
    assert.equal(rpcCalls[0]?.method, "session/set_model");
    assert.equal(getAcpSessionModels(fakeState).currentModelId, "gemini-4-neon-high");

    applyConfigOptions(fakeState, [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "gemini-4-carbon-low",
        options: [
          { value: "gemini-4-carbon-low", name: "Low" },
          { value: "gemini-4-neon-high", name: "Neon High" },
        ],
      },
      {
        id: "effort",
        name: "Effort",
        category: "thought_level",
        type: "select",
        currentValue: "low",
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
        ],
      },
    ]);
    await syncAcpPromptConfig(
      "user-r4",
      "host-models-test",
      "acp-1",
      { model: "gemini-4-neon-high", effort: "high" },
      async (_u, _h, _c, configId, value) => {
        setCalls.push({ configId, value });
        return fakeState.configOptions;
      },
    );
    assert.deepEqual(setCalls, [
      { configId: "model", value: "gemini-4-neon-high" },
      { configId: "effort", value: "high" },
    ]);
  } finally {
    sessions.delete(sessionKey("user-r4", "host-models-test", "agy:acp-1"));
  }
});
