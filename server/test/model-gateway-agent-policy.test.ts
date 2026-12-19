import assert from "node:assert/strict";
import test from "node:test";
import { AgentRuntimeError, resolveAgentRunPolicy } from "../src/modelGateway/agent/index.js";
import { sanitizeToolOutput, stableDigest } from "../src/modelGateway/agent/security.js";
import {
  availableAgentToolDefinitions,
  validateAgentToolArguments,
  validateRelativeWorkspacePath,
} from "../src/modelGateway/agent/tools.js";
import type {
  AgentModelProfile,
  AgentWorkspaceAuthority,
} from "../src/modelGateway/agent/types.js";

const model: AgentModelProfile = {
  endpointId: "me:v1:one",
  modelId: "tool-model",
  capabilities: {
    streaming: "supported",
    systemPrompt: "supported",
    imageInput: "unknown",
    fileInput: "unknown",
    toolCalling: "supported",
    parallelToolCalls: "unsupported",
    structuredOutput: "unknown",
    reasoningSummary: "unknown",
    usageInputTokens: "supported",
    usageOutputTokens: "supported",
    usageCostUsd: "unsupported",
  },
  costBasis: "unpriced",
};

const readWorkspace: AgentWorkspaceAuthority = {
  kind: "verified-workspace",
  id: "ws:v1:source",
  verified: true,
  canonicalRootToken: "root-opaque:source",
  writable: false,
};

const worktree: AgentWorkspaceAuthority = {
  kind: "isolated-worktree",
  id: "ws:v1:worker-1",
  verified: true,
  canonicalRootToken: "root-opaque:worker",
  sourceWorkspaceId: "ws:v1:source",
  isolationId: "worktree:v1:one",
  writable: true,
};

test("policy defaults to read-only and exposes only read tools", () => {
  const resolved = resolveAgentRunPolicy(model, readWorkspace, undefined);
  assert.equal(resolved.policy.mode, "read-only");
  assert.deepEqual(resolved.policy.allowedChecks, []);
  assert.deepEqual(
    availableAgentToolDefinitions(resolved.policy).map((definition) => definition.function.name),
    ["workspace_list", "workspace_read", "workspace_search"],
  );
});

test("unsupported tool capability and unsafe write workspaces fail closed", () => {
  assert.throws(
    () =>
      resolveAgentRunPolicy(
        { ...model, capabilities: { ...model.capabilities, toolCalling: "unknown" } },
        readWorkspace,
        undefined,
      ),
    (error: unknown) =>
      error instanceof AgentRuntimeError && error.code === "model_tool_calling_unsupported",
  );
  assert.throws(
    () =>
      resolveAgentRunPolicy(model, readWorkspace, { mode: "workspace-write" }),
    (error: unknown) =>
      error instanceof AgentRuntimeError &&
      error.code === "workspace_write_requires_isolated_worktree",
  );
  assert.throws(
    () =>
      resolveAgentRunPolicy(
        model,
        { ...worktree, sourceWorkspaceId: worktree.id },
        { mode: "workspace-write" },
      ),
    (error: unknown) =>
      error instanceof AgentRuntimeError && error.code === "invalid_agent_workspace",
  );
});

test("budgets require honest capabilities and stay inside hard bounds", () => {
  assert.throws(
    () =>
      resolveAgentRunPolicy(
        model,
        worktree,
        { mode: "workspace-write", budgets: { maxKnownCostUsd: 1 } },
      ),
    (error: unknown) =>
      error instanceof AgentRuntimeError &&
      error.code === "cost_budget_requires_known_pricing",
  );
  assert.throws(
    () =>
      resolveAgentRunPolicy(
        {
          ...model,
          capabilities: { ...model.capabilities, usageOutputTokens: "unknown" },
        },
        readWorkspace,
        { budgets: { maxTotalTokens: 1000 } },
      ),
    (error: unknown) =>
      error instanceof AgentRuntimeError &&
      error.code === "token_budget_requires_usage_capabilities",
  );
  assert.throws(
    () =>
      resolveAgentRunPolicy(model, readWorkspace, {
        budgets: { maxModelCalls: 1000 },
      }),
    (error: unknown) =>
      error instanceof AgentRuntimeError && error.code === "invalid_agent_budget",
  );
});

test("write policy exposes bounded validation checks", () => {
  const resolved = resolveAgentRunPolicy(model, worktree, {
    mode: "workspace-write",
    allowedChecks: ["typecheck", "unit:core"],
  });
  assert.deepEqual(
    availableAgentToolDefinitions(resolved.policy).map((definition) => definition.function.name),
    ["workspace_list", "workspace_read", "workspace_search", "workspace_write", "run_validation"],
  );
  assert.equal(
    validateAgentToolArguments(
      "run_validation",
      JSON.stringify({ check: "typecheck", timeoutSeconds: 30 }),
      resolved.policy,
    ).check,
    "typecheck",
  );
  assert.throws(
    () =>
      validateAgentToolArguments(
        "run_validation",
        JSON.stringify({ check: "rm -rf" }),
        resolved.policy,
      ),
    /validation_check_not_allowed|check_length_invalid|invalid_json/,
  );
});

test("relative workspace paths reject absolute, traversal, Windows and reserved forms", () => {
  for (const safe of ["src/index.ts", "文档/设计.md", "a/b/c.test.ts"]) {
    assert.equal(validateRelativeWorkspacePath(safe), safe);
  }
  const unsafe = [
    "../secret",
    "src/../../secret",
    "/etc/passwd",
    "C:/Windows/win.ini",
    "C:\\Windows\\win.ini",
    "\\\\server\\share\\x",
    "src/file.txt:ads",
    "CON.txt",
    "dir./file",
    "src//file",
    "src/%2e%2e/file",
  ];
  for (const candidate of unsafe) {
    assert.throws(
      () => validateRelativeWorkspacePath(candidate),
      /path_(?:not_relative|segment_invalid|length_invalid)/,
      candidate,
    );
  }
});

test("tool arguments reject unknown fields and ambiguous JSON before dispatch", () => {
  const policy = resolveAgentRunPolicy(model, worktree, {
    mode: "workspace-write",
    allowedChecks: ["typecheck"],
  }).policy;
  assert.throws(
    () =>
      validateAgentToolArguments(
        "workspace_write",
        '{"path":"src/a.ts","content":"x","workspaceId":"other"}',
        policy,
      ),
    /tool_argument_unknown_field/,
  );
  assert.throws(
    () =>
      validateAgentToolArguments(
        "workspace_write",
        '{"path":"src/a.ts","path":"src/b.ts","content":"x"}',
        policy,
      ),
    /tool_arguments_invalid_json/,
  );
});

test("output firewall redacts secrets and host paths and remains bounded", () => {
  const raw = [
    "Authorization: Bearer top-secret-token",
    "api_key=sk-super-secret-123456789",
    "C:\\Users\\alice\\private\\notes.txt",
    "file:///home/alice/project/app.ts",
    "ok line",
  ].join("\n");
  const output = sanitizeToolOutput(raw, 1000);
  assert.doesNotMatch(output, /top-secret-token|super-secret|alice|C:\\Users|file:\/\//i);
  assert.match(output, /\[redacted\]/);
  assert.match(output, /\[local-path\]/);
  const bounded = sanitizeToolOutput("x".repeat(1000), 40);
  assert.ok(bounded.length <= 40);
  assert.match(bounded, /truncated/);
});

test("stable digest ignores object key order", () => {
  assert.equal(
    stableDigest({ b: 2, a: { d: 4, c: 3 } }),
    stableDigest({ a: { c: 3, d: 4 }, b: 2 }),
  );
});
