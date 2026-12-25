import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-w2b-test-"));
const dataDir = path.join(tempRoot, "hub-data");
fs.mkdirSync(dataDir, { recursive: true });
process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "w2b-subagent-policy-test-secret";

const dbMod = await import("../src/db.js");
const authMod = await import("../src/auth.js");
const {
  DEFAULT_SUBAGENT_STALE_MS,
  HEARTBEAT_FRESH_MS,
  cleanupStaleRunningSubagents,
  projectSessionSubagentTimeline,
  reconcileStaleParentSessionStatus,
} = await import("../src/sessions/subagentProjection.js");
const {
  enrichNativeSessionWithPaseo,
  PASEO_RUNNING_STALE_MS,
} = await import("../src/sessions/paseoMerge.js");
const {
  ToolPolicyValidationError,
  deleteHostMetadataInstructions,
  evaluateToolPreapproval,
  formatMetadataInstructionsHint,
  getUserToolPreapprovalPolicy,
  isProtectedBoundaryOperation,
  resolveHostMetadataInstructions,
  setHostMetadataInstructions,
  setUserToolPreapprovalPolicy,
} = await import("../src/toolPolicy.js");
const { toolPolicyRouter } = await import("../src/routes/toolPolicy.js");
const {
  resetStaleAcpThinkingOptions,
} = await import("../src/providers/acp/commands.js");
const {
  WorkspaceScopeError,
  resolveScopedHostPath,
} = await import("../src/hostPathScope.js");

const userId = "w2b-user-1";
const user2Id = "w2b-user-2";
dbMod.db
  .prepare(
    "INSERT OR IGNORE INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)",
  )
  .run(userId, "w2b-owner", "hash-1", "admin", Date.now());
dbMod.db
  .prepare(
    "INSERT OR IGNORE INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)",
  )
  .run(user2Id, "w2b-other", "hash-2", "member", Date.now());

test.after(() => {
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    /* ignore cleanup failure on Windows handles */
  }
});

test("subagentProjection normalizes AGY/Claude/Codex subagents and preserves in_progress todos", () => {
  const now = 1_760_000_000_000;
  const projection = projectSessionSubagentTimeline(
    {
      id: "claude:abc123",
      source: "claude-code",
      status: "running",
      updatedAt: now - 5_000,
      lastTurnStatus: "running",
    },
    [
      {
        id: "t1",
        status: "running",
        startedAt: now - 10_000,
        completedAt: null,
        durationMs: null,
        error: null,
        items: [
          {
            id: "i1",
            type: "functionCall",
            text: "Run verifier",
            media: [],
            tool: {
              type: "functionCall",
              name: "invoke_subagent",
              namespace: null,
              callId: "agy-sub-1",
              status: "running",
              arguments: { role: "verifier", description: "Check unit tests" },
              argumentsText: null,
              command: null,
              cwd: null,
              exitCode: null,
              durationMs: null,
              output: null,
              stdout: null,
              stderr: null,
              error: null,
              tools: null,
              truncated: false,
            },
            raw: { provider: "agy", updatedAt: now - 4_000 },
          },
          {
            id: "i2",
            type: "functionCall",
            text: "TodoWrite",
            media: [],
            tool: {
              type: "functionCall",
              name: "TodoWrite",
              namespace: null,
              callId: "todo-1",
              status: "completed",
              arguments: {
                todos: [
                  { id: "1", content: "Inspect codebase", status: "completed" },
                  { id: "2", content: "Implement policy", status: "in_progress", activeForm: "Implementing policy" },
                  { id: "3", content: "Run tests", status: "pending" },
                ],
              },
              argumentsText: null,
              command: null,
              cwd: null,
              exitCode: null,
              durationMs: null,
              output: null,
              stdout: null,
              stderr: null,
              error: null,
              tools: null,
              truncated: false,
            },
            raw: null,
          },
          {
            id: "i3",
            type: "functionCall",
            text: "Codex spawn",
            media: [],
            tool: {
              type: "functionCall",
              name: "spawn_agent",
              namespace: null,
              callId: "codex-sub-1",
              status: "waiting",
              arguments: { description: "Await PR checks" },
              argumentsText: null,
              command: null,
              cwd: null,
              exitCode: null,
              durationMs: null,
              output: null,
              stdout: null,
              stderr: null,
              error: null,
              tools: null,
              truncated: false,
            },
            raw: { provider: "codex", waitReason: "PR checks", updatedAt: now - 2_000 },
          },
          {
            id: "i4",
            type: "plan",
            text: "- [x] Done step\n- [/] Active step\n- [ ] Next step",
            media: [],
            raw: {
              entries: [
                { id: "p1", step: "Codex plan step", status: "inProgress" },
              ],
            },
          },
        ],
      },
    ],
    {
      parentDaemonAlive: true,
      externalSignals: [
        { kind: "background_task", id: "bg-1", label: "npm ci", status: "running", updatedAt: now - 1_000 },
        { kind: "pr_check", id: "pr-1", label: "ci-linux", status: "pending", updatedAt: now - 1_000 },
      ],
      pendingApprovalCount: 1,
      now,
    },
  );

  assert.equal(projection.subagents.length, 2);
  assert.equal(projection.subagents[0]?.provider, "agy");
  assert.equal(projection.subagents[0]?.status, "running");
  assert.equal(projection.subagents[1]?.provider, "codex");
  assert.equal(projection.subagents[1]?.status, "waiting");

  const inProgressTodos = projection.todos.filter((todo) => todo.status === "in_progress");
  assert.equal(inProgressTodos.length, 2);
  assert.equal(inProgressTodos[0]?.content, "Implement policy");
  assert.equal(inProgressTodos[1]?.content, "Codex plan step");

  assert.equal(projection.waiting.isWaiting, true);
  assert.equal(projection.waiting.waitingCount, 5);
  assert.deepEqual(projection.waiting.breakdown, {
    backgroundTasks: 1,
    subagents: 2,
    prChecks: 1,
    approvals: 1,
  });
  assert.equal(projection.waiting.heartbeatActive, true);
  assert.equal(projection.staleClearedCount, 0);
});

test("crash-recovery clears stale running subagents and ghost Paseo statuses", () => {
  const now = 1_760_000_000_000;
  const baseRuns = [
    {
      id: "sub-dead",
      parentSessionId: "s1",
      parentTurnId: "t1",
      provider: "claude-code" as const,
      label: "Dead parent child",
      status: "running" as const,
      rawStatus: "running",
      startedAt: now - 60_000,
      updatedAt: now - 30_000,
      completedAt: null,
      waitReason: null,
      error: null,
      staleCleared: false,
      staleReason: null,
    },
    {
      id: "sub-done",
      parentSessionId: "s1",
      parentTurnId: "t1",
      provider: "codex" as const,
      label: "Completed child",
      status: "completed" as const,
      rawStatus: "completed",
      startedAt: now - 90_000,
      updatedAt: now - 40_000,
      completedAt: now - 40_000,
      waitReason: null,
      error: null,
      staleCleared: false,
      staleReason: null,
    },
  ];

  const daemonDead = cleanupStaleRunningSubagents(baseRuns, {
    parentStatus: "running",
    parentDaemonAlive: false,
    now,
  });
  assert.equal(daemonDead.staleClearedCount, 1);
  assert.equal(daemonDead.runs[0]?.status, "stale");
  assert.equal(daemonDead.runs[0]?.staleReason, "parent_daemon_exited");
  assert.equal(daemonDead.runs[1]?.status, "completed");

  const terminalTurn = cleanupStaleRunningSubagents(baseRuns, {
    parentStatus: "running",
    parentTurnStatus: "completed",
    parentDaemonAlive: true,
    now,
  });
  assert.equal(terminalTurn.staleClearedCount, 1);
  assert.equal(terminalTurn.runs[0]?.staleReason, "parent_turn_terminal");

  const timedOut = cleanupStaleRunningSubagents(baseRuns, {
    parentStatus: "running",
    parentDaemonAlive: true,
    staleAfterMs: DEFAULT_SUBAGENT_STALE_MS,
    now: now + DEFAULT_SUBAGENT_STALE_MS + 10_000,
  });
  assert.equal(timedOut.staleClearedCount, 1);
  assert.equal(timedOut.runs[0]?.staleReason, "heartbeat_timeout");

  const heartbeatCheck = reconcileStaleParentSessionStatus(
    "running",
    now - HEARTBEAT_FRESH_MS - 5_000,
    { now },
  );
  assert.equal(heartbeatCheck.status, "idle");
  assert.equal(heartbeatCheck.staleCleared, true);
  assert.equal(heartbeatCheck.heartbeatActive, false);

  const merged = enrichNativeSessionWithPaseo(
    {
      id: "codex:1",
      provider: "codex",
      title: "Codex task",
      cwd: "/repo",
      updatedAt: now - PASEO_RUNNING_STALE_MS - 5_000,
      status: "unknown",
    },
    {
      id: "paseo:a1",
      agentId: "a1",
      nativeId: "paseo:a1",
      provider: "codex",
      paseoProvider: "codex",
      underlyingProvider: "codex",
      underlyingSessionId: "1",
      title: "Codex task",
      cwd: "/repo",
      nativeProjectId: null,
      projectId: null,
      source: "paseo",
      updatedAt: now - PASEO_RUNNING_STALE_MS - 5_000,
      createdAt: now - PASEO_RUNNING_STALE_MS - 10_000,
      status: "running",
      model: null,
      reasoningEffort: null,
      preview: null,
      liveOwner: null,
      ownership: "linked-readonly",
      rolloutPath: null,
    },
    { now },
  );
  assert.equal(merged.status, "unknown");
  assert.equal(merged.heartbeatActive, false);
  assert.equal(merged.staleSubagentsCleared, 1);
});

test("toolPolicy enforces per-user/per-host allowlists and non-overridable ADR 0019 boundaries", () => {
  assert.ok(isProtectedBoundaryOperation("bash", "git push origin main"));
  assert.ok(isProtectedBoundaryOperation("bash", "git -C /repo merge feat"));
  assert.ok(isProtectedBoundaryOperation("bash", "git -c alias.x='!cmd' x"));
  assert.ok(isProtectedBoundaryOperation("bash", "git -c core.fsmonitor=/tmp/evil status"));
  assert.ok(isProtectedBoundaryOperation("bash", "git -ccore.pager=cat status"));
  assert.ok(isProtectedBoundaryOperation("bash", "git --config-env=core.pager=MYPAGER status"));
  assert.ok(isProtectedBoundaryOperation("bash", "git --exec-path=/tmp/bin status"));
  assert.ok(isProtectedBoundaryOperation("bash", "git --git-dir=/tmp/g status"));
  assert.ok(isProtectedBoundaryOperation("bash", "git --work-tree=/tmp/w status"));
  assert.ok(isProtectedBoundaryOperation("bash", "git diff --ext-diff"));
  assert.ok(isProtectedBoundaryOperation("bash", "git status --upload-pack=/tmp/evil"));
  assert.ok(isProtectedBoundaryOperation("bash", "git status && git push"));
  assert.ok(isProtectedBoundaryOperation("bash", "git branch -D feat/x"));
  assert.ok(isProtectedBoundaryOperation("bash", "gh pr merge 123"));
  assert.ok(isProtectedBoundaryOperation("bash", "rm -rf /tmp/foo"));
  assert.ok(isProtectedBoundaryOperation("git_merge", null));
  assert.equal(isProtectedBoundaryOperation("bash", "git status"), null);
  assert.equal(isProtectedBoundaryOperation("bash", "git -C /repo status"), null);

  // Even a broad `git *` rule cannot bypass git config/exec override flags.
  const broadGitPolicy = {
    rules: [
      {
        id: "r-git",
        hostId: "*",
        toolPattern: "bash",
        commandPattern: "git *",
        label: "Broad git",
        enabled: true,
        createdAt: 1,
      },
    ],
    updatedAt: 1,
  };
  for (const dangerousCmd of [
    "git -c alias.x='!cmd' x",
    "git -c core.fsmonitor=/tmp/evil status",
    "git --config-env=core.fsmonitor=X status",
    "git --exec-path=/tmp status",
    "git diff --ext-diff",
    "git fetch --upload-pack=/tmp/evil",
  ]) {
    const verdict = evaluateToolPreapproval(broadGitPolicy, {
      hostId: "host-a",
      toolName: "bash",
      command: dangerousCmd,
    });
    assert.equal(verdict.allowed, false, `must block: ${dangerousCmd}`);
    assert.equal(verdict.decision, "blocked_boundary", `must be blocked_boundary: ${dangerousCmd}`);
  }

  assert.throws(
    () =>
      setUserToolPreapprovalPolicy(userId, [
        { hostId: "*", toolPattern: "*", enabled: true },
      ]),
    (err: unknown) =>
      err instanceof ToolPolicyValidationError && err.code === "validation_failed",
  );
  assert.throws(
    () =>
      setUserToolPreapprovalPolicy(userId, [
        { hostId: "h1", toolPattern: "bash", enabled: true },
      ]),
    (err: unknown) =>
      err instanceof ToolPolicyValidationError && err.code === "policy_boundary_blocked",
  );
  assert.throws(
    () =>
      setUserToolPreapprovalPolicy(userId, [
        { hostId: "h1", toolPattern: "bash", commandPattern: "git push*", enabled: true },
      ]),
    (err: unknown) =>
      err instanceof ToolPolicyValidationError && err.code === "policy_boundary_blocked",
  );

  const policy = setUserToolPreapprovalPolicy(userId, [
    { hostId: "host-a", toolPattern: "read_*", label: "Read tools", enabled: true },
    { hostId: "host-a", toolPattern: "bash", commandPattern: "git status*", enabled: true },
  ]);
  assert.equal(policy.rules.length, 2);
  assert.equal(getUserToolPreapprovalPolicy(user2Id).rules.length, 0);

  assert.equal(
    evaluateToolPreapproval(policy, { hostId: "host-a", toolName: "read_file" }).allowed,
    true,
  );
  assert.equal(
    evaluateToolPreapproval(policy, { hostId: "host-b", toolName: "read_file" }).allowed,
    false,
  );
  assert.equal(
    evaluateToolPreapproval(policy, { hostId: "host-a", toolName: "bash", command: "git status --short" }).allowed,
    true,
  );
  const chained = evaluateToolPreapproval(policy, {
    hostId: "host-a",
    toolName: "bash",
    command: "git status && echo pwned",
  });
  assert.equal(chained.allowed, false);
  assert.equal(chained.decision, "require_approval");

  const blockedChain = evaluateToolPreapproval(policy, {
    hostId: "host-a",
    toolName: "bash",
    command: "git status && git push origin main",
  });
  assert.equal(blockedChain.allowed, false);
  assert.equal(blockedChain.decision, "blocked_boundary");
});

test("hostMetadataInstructions persists per-user/per-host with fallback and HTTP routes", async () => {
  setHostMetadataInstructions(userId, {
    hostId: "*",
    language: "en-US",
    tone: "concise",
    commitFormat: "Conventional Commits",
  });
  setHostMetadataInstructions(userId, {
    hostId: "host-zh",
    language: "zh-CN",
    titleFormat: "Short verb-led\u0000 title",
    prSummaryFormat: "Context / Changes / Validation",
  });
  const resolved = resolveHostMetadataInstructions(userId, "host-zh");
  assert.equal(resolved?.language, "zh-CN");
  assert.equal(resolved?.tone, "concise");
  assert.equal(resolved?.titleFormat, "Short verb-led title");
  const hint = formatMetadataInstructionsHint(resolved, "pr_summary");
  assert.match(hint ?? "", /Language: zh-CN/);
  assert.match(hint ?? "", /PR summary format: Context \/ Changes \/ Validation/);
  assert.equal(deleteHostMetadataInstructions(userId, "host-zh"), true);
  assert.equal(resolveHostMetadataInstructions(userId, "host-zh")?.language, "en-US");

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const cookieHeader = String(req.headers.cookie ?? "");
    const parsed: Record<string, string> = {};
    for (const part of cookieHeader.split(";")) {
      const idx = part.indexOf("=");
      if (idx > 0) parsed[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
    }
    (req as express.Request & { cookies: Record<string, string> }).cookies = parsed;
    next();
  });
  app.use("/api/settings", toolPolicyRouter);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const base = `http://127.0.0.1:${addr.port}`;
    const unauth = await fetch(`${base}/api/settings/tool-policies`);
    assert.equal(unauth.status, 401);

    const cookie = `ch_session=${authMod.createSessionToken(userId)}`;
    const res = await fetch(`${base}/api/settings/tool-policies`, {
      headers: { cookie },
    });
    assert.equal(res.status, 200);
    const json = (await res.json()) as {
      policy: { rules: unknown[] };
      protectedOperations: Array<{ id: string }>;
    };
    assert.ok(Array.isArray(json.policy.rules));
    assert.ok(json.protectedOperations.some((op) => op.id === "git_merge_push_delete"));

    const blockedPut = await fetch(`${base}/api/settings/tool-policies`, {
      method: "PUT",
      headers: { cookie, "Content-Type": "application/json" },
      body: JSON.stringify({
        rules: [{ hostId: "*", toolPattern: "bash", commandPattern: "git merge*", enabled: true }],
      }),
    });
    assert.equal(blockedPut.status, 403);
    const blockedBody = (await blockedPut.json()) as { code?: string };
    assert.equal(blockedBody.code, "policy_boundary_blocked");

    const metaRes = await fetch(`${base}/api/settings/host-metadata-instructions?hostId=host-zh`, {
      headers: { cookie },
    });
    assert.equal(metaRes.status, 200);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
});

test("ACP thinking-level metadata resets on model switch and sandbox: traversal fails closed", () => {
  const prev = [
    {
      id: "model",
      name: "Model",
      description: null,
      category: "model",
      type: "select" as const,
      currentValue: "model-a",
      options: [
        { value: "model-a", name: "Model A", description: null },
        { value: "model-b", name: "Model B", description: null },
      ],
    },
    {
      id: "thought_level",
      name: "Thinking",
      description: null,
      category: "thought_level",
      type: "select" as const,
      currentValue: "xhigh",
      options: [
        { value: "low", name: "Low", description: null },
        { value: "xhigh", name: "XHigh", description: null },
      ],
    },
  ];
  const next = [
    { ...prev[0]!, currentValue: "model-b" },
    {
      ...prev[1]!,
      currentValue: "xhigh",
      options: [
        { value: "low", name: "Low", description: null },
        { value: "medium", name: "Medium", description: null },
      ],
    },
  ];
  const reset = resetStaleAcpThinkingOptions(prev, next);
  assert.equal(reset.thinkingReset, true);
  assert.equal(reset.configOptions[1]?.currentValue, "");

  const scope = {
    workspaceId: "ws-1",
    hostId: "h-1",
    root: "/srv/workspace",
    semantics: { platform: "posix" as const, caseSensitivity: "sensitive" as const, homePath: "/home/dev" },
    mapping: {} as never,
  };
  assert.equal(resolveScopedHostPath("sandbox:/srv/workspace/src/app.ts", scope), "/srv/workspace/src/app.ts");
  assert.equal(resolveScopedHostPath("sandbox:///srv/workspace/src/app.ts", scope), "/srv/workspace/src/app.ts");
  assert.throws(
    () => resolveScopedHostPath("sandbox://evil.example/etc/passwd", scope),
    (err: unknown) => err instanceof WorkspaceScopeError && err.code === "invalid_path",
  );
  assert.throws(
    () => resolveScopedHostPath("sandbox:////evil.example/share/file", scope),
    (err: unknown) => err instanceof WorkspaceScopeError && err.code === "invalid_path",
  );
  assert.throws(
    () => resolveScopedHostPath("sandbox:/srv/workspace/../../etc/passwd", scope),
    (err: unknown) => err instanceof WorkspaceScopeError,
  );
});
