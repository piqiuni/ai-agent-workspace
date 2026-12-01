import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  MEMORY_INDEX_LIMITS,
  MemoryIndexQueryError,
  buildMemoryIndexResponse,
  parseMemoryIndexQuery,
  planMemoryIndexWorkspaces,
  projectMemoryEntrySummary,
  scanMemoryIndexWorkspaces,
  type MemoryIndexHostInput,
  type MemoryIndexQuery,
  type MemoryIndexWorkspaceInput,
} from "../src/memoryIndex.js";

const USER = "user-a";

function tempRoot(t: test.TestContext): string {
  const root = path.join(os.tmpdir(), `memory-index-${crypto.randomUUID()}`);
  fs.mkdirSync(root, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function workspace(
  id: string,
  userId: string,
  projectId: string | null,
  hostId: string,
  cwd: string,
): MemoryIndexWorkspaceInput {
  return { id, userId, projectId, hostId, cwd, branch: null };
}

function localHost(id: string, providers: string[] = []): MemoryIndexHostInput {
  return {
    id,
    userId: USER,
    config: { name: `Host ${id}`, kind: "local", enabled: true, providers },
  };
}

function verified(root: string) {
  return {
    state: "verified",
    hostRoot: root,
    platform: process.platform === "win32" ? "win32" : "posix",
    caseSensitivity: process.platform === "win32" ? "insensitive" : "sensitive",
    homePath: null,
  };
}

function query(overrides: Partial<MemoryIndexQuery> = {}): MemoryIndexQuery {
  return {
    projectId: null,
    hostId: null,
    provider: null,
    q: null,
    limit: MEMORY_INDEX_LIMITS.maxEntries,
    ...overrides,
  };
}

test("planning is fail closed for disabled, unverified, unsupported and cross-user sources", (t) => {
  const root = tempRoot(t);
  const workspaces = [
    workspace("ws-ok", USER, "p1", "h-local", root),
    workspace("ws-unverified", USER, "p1", "h-local", path.join(root, "unverified")),
    workspace("ws-disabled", USER, "p2", "h-off", path.join(root, "disabled")),
    workspace("ws-foreign", "user-b", "p3", "h-local", path.join(root, "foreign")),
    workspace("ws-agent", USER, "p4", "h-agent", path.join(root, "agent")),
  ];
  const hosts: MemoryIndexHostInput[] = [
    localHost("h-local"),
    {
      id: "h-off",
      userId: USER,
      config: { name: "Disabled", kind: "local", enabled: false },
    },
    {
      id: "h-agent",
      userId: USER,
      config: { name: "Agent", kind: "agent", enabled: true },
    },
  ];
  const plans = planMemoryIndexWorkspaces(USER, workspaces, hosts, (id) =>
    id === "ws-unverified"
      ? { ...verified(root), state: "pending" }
      : id === "ws-agent"
        ? verified(path.join(root, "agent"))
        : verified(root),
  );

  assert.equal(plans[0]?.skipReason, null);
  assert.equal(plans[0]?.root, root);
  assert.equal(plans[1]?.skipReason, "path_unverified");
  assert.equal(plans[2]?.skipReason, "host_disabled");
  assert.equal(plans[3]?.skipReason, "cross_user");
  assert.equal(plans[4]?.skipReason, "platform_unsupported");
});

test("multi-host index keeps source refs, stale markers and bounded summaries", async (t) => {
  const rootA = tempRoot(t);
  const rootB = tempRoot(t);
  fs.writeFileSync(
    path.join(rootA, "PROJECT_MEMORY.md"),
    [
      "# PROJECT MEMORY",
      "",
      "## Gateway lifecycle",
      "- source: docs/adr/0003-gateway-lifecycle.md",
      "- date: 2026-12-01",
      "- applies-to: gateway",
      "",
      "Keep the Gateway lifecycle local and observable.",
      "",
      "## PWA cache claim",
      "- source: docs/progress.md",
      "- date: 2026-11-01",
      "- applies-to: pwa",
      "- status: stale",
      "- stale-reason: superseded by the release notes",
      "",
      "The old cache claim is kept only for provenance.",
    ].join("\n"),
  );
  fs.writeFileSync(
    path.join(rootB, "PROJECT_MEMORY.md"),
    [
      "# PROJECT MEMORY",
      "",
      "## Remote decision",
      "- source: notes/remote.md",
      "- date: 2026-12-02",
      "- applies-to: ssh",
      "",
      "Remote hosts prefer managed websockets.",
    ].join("\n"),
  );

  const sshHost: MemoryIndexHostInput = {
    id: "h-ssh",
    userId: USER,
    config: { name: "Remote", kind: "ssh", sshTarget: "fixture@example" },
  };
  const plans = planMemoryIndexWorkspaces(
    USER,
    [
      workspace("ws-a", USER, "project-a", "h-local", rootA),
      workspace("ws-b", USER, "project-b", "h-ssh", "/work/b"),
    ],
    [localHost("h-local"), sshHost],
    (id) => verified(id === "ws-b" ? "/work/b" : rootA),
  );
  const scans = await scanMemoryIndexWorkspaces(plans, {
    runRemoteAsync: async () => ({
      ok: true,
      code: 0,
      stdout:
        "@@MEMORY:PROJECT_MEMORY.md:present:4096\n" +
        fs.readFileSync(path.join(rootB, "PROJECT_MEMORY.md"), "utf8") +
        "\n@@MEMORYEND:PROJECT_MEMORY.md\n",
      stderr: "",
      timedOut: false,
    }),
  });
  const index = buildMemoryIndexResponse({ query: query(), scans });

  assert.equal(index.totals.workspacesPlanned, 2);
  assert.equal(index.totals.workspacesScanned, 2);
  assert.equal(index.totals.errors, 0);
  const stale = index.entries.find((entry) => entry.title === "PWA cache claim");
  assert.equal(stale?.status, "stale");
  assert.equal(stale?.staleReason, "superseded by the release notes");
  assert.equal(stale?.workspaceId, "ws-a");
  assert.equal(stale?.projectId, "project-a");
  assert.equal(stale?.hostName, "Host h-local");
  const remote = index.entries.find((entry) => entry.title === "Remote decision");
  assert.equal(remote?.workspaceId, "ws-b");
  assert.equal(remote?.hostName, "Remote");
  const gateway = index.entries.find((entry) => entry.title === "Gateway lifecycle");
  assert.equal(gateway?.summary, "Keep the Gateway lifecycle local and observable.");
  assert.ok(!Object.hasOwn(index, "document"));
  assert.ok(index.entries.every((entry) => entry.summary.length <= MEMORY_INDEX_LIMITS.maxSummaryChars));
});

test("keyword, project, host and provider filters stay bounded", async (t) => {
  const root = tempRoot(t);
  fs.writeFileSync(
    path.join(root, "PROJECT_MEMORY.md"),
    [
      "## Gateway lifecycle",
      "- source: docs/gateway.md",
      "- date: 2026-12-01",
      "- applies-to: gateway",
      "",
      "Gateway decisions live here.",
      "",
      "## Claude terminal",
      "- source: docs/claude.md",
      "- date: 2026-12-02",
      "- applies-to: terminal",
      "",
      "Claude terminal decisions live here.",
    ].join("\n"),
  );
  const plans = planMemoryIndexWorkspaces(
    USER,
    [workspace("ws-a", USER, "p1", "h-codex", root)],
    [localHost("h-codex", ["codex", "claude-code"])],
    () => verified(root),
  );
  const scans = await scanMemoryIndexWorkspaces(plans);

  const keyword = buildMemoryIndexResponse({ query: query({ q: "gateway" }), scans });
  assert.deepEqual(keyword.entries.map((entry) => entry.title), ["Gateway lifecycle"]);
  assert.equal(keyword.totals.entriesMatched, 1);

  const provider = buildMemoryIndexResponse({
    query: query({ provider: "claude-code" }),
    scans,
  });
  assert.deepEqual(provider.entries.map((entry) => entry.title), [
    "Gateway lifecycle",
    "Claude terminal",
  ]);

  const otherProvider = buildMemoryIndexResponse({
    query: query({ provider: "agy" }),
    scans,
  });
  assert.equal(otherProvider.entries.length, 0);

  const project = buildMemoryIndexResponse({ query: query({ projectId: "p1" }), scans });
  assert.equal(project.entries.length, 2);
  const otherProject = buildMemoryIndexResponse({ query: query({ projectId: "p2" }), scans });
  assert.equal(otherProject.entries.length, 0);

  const otherHost = buildMemoryIndexResponse({ query: query({ hostId: "h-nope" }), scans });
  assert.equal(otherHost.entries.length, 0);
});

test("per-workspace and response caps truncate instead of silently dropping", async (t) => {
  const root = tempRoot(t);
  const entries = Array.from({ length: 45 }, (_, index) =>
    [
      `## Entry ${index + 1}`,
      "- source: docs/progress.md",
      "- date: 2026-12-02",
      `- applies-to: topic-${index + 1}`,
      "",
      `Body ${index + 1}`,
    ].join("\n"),
  );
  fs.writeFileSync(path.join(root, "PROJECT_MEMORY.md"), entries.join("\n\n"));
  const plans = planMemoryIndexWorkspaces(
    USER,
    [workspace("ws-a", USER, "p1", "h-local", root)],
    [localHost("h-local")],
    () => verified(root),
  );
  const scans = await scanMemoryIndexWorkspaces(plans);
  assert.equal(scans[0]?.document?.entryCount, 45);
  assert.equal(scans[0]?.entries.length, MEMORY_INDEX_LIMITS.maxEntriesPerWorkspace);
  assert.equal(scans[0]?.truncated, true);

  const index = buildMemoryIndexResponse({ query: query({ limit: 5 }), scans });
  assert.equal(index.entries.length, 5);
  assert.equal(index.totals.entriesReturned, 5);
  assert.equal(index.totals.truncated, true);
});

test("scan failures are reported per Workspace, not as empty memory", async (t) => {
  const missing = path.join(os.tmpdir(), `memory-index-missing-${crypto.randomUUID()}`);
  const plans = planMemoryIndexWorkspaces(
    USER,
    [workspace("ws-missing", USER, "p1", "h-local", missing)],
    [localHost("h-local")],
    () => verified(missing),
  );
  const scans = await scanMemoryIndexWorkspaces(plans);
  assert.equal(scans[0]?.status, "error");
  assert.equal(scans[0]?.errorCode, "path_unverified");
  assert.equal(scans[0]?.document, null);
  const index = buildMemoryIndexResponse({ query: query(), scans });
  assert.equal(index.sources[0]?.status, "error");
  assert.equal(index.totals.errors, 1);
  assert.equal(index.entries.length, 0);
});

test("missing PROJECT_MEMORY.md is empty; disabled and unverified are never read", async (t) => {
  const root = tempRoot(t);
  const emptyRoot = tempRoot(t);
  fs.writeFileSync(
    path.join(root, "PROJECT_MEMORY.md"),
    "## Hidden\n- source: x\n- date: 2026-12-02\n- applies-to: y\n\nnot read",
  );
  const plans = planMemoryIndexWorkspaces(
    USER,
    [
      workspace("ws-empty", USER, "p1", "h-local", emptyRoot),
      workspace("ws-disabled", USER, "p1", "h-off", root),
      workspace("ws-unverified", USER, "p1", "h-local", root),
    ],
    [
      localHost("h-local"),
      { id: "h-off", userId: USER, config: { name: "Off", kind: "local", enabled: false } },
    ],
    (id) =>
      id === "ws-empty"
        ? verified(emptyRoot)
        : id === "ws-unverified"
          ? { ...verified(root), state: "pending" }
          : verified(root),
  );
  const scans = await scanMemoryIndexWorkspaces(plans);
  assert.equal(scans[0]?.status, "empty");
  assert.equal(scans[0]?.document?.status, "missing");
  assert.equal(scans[1]?.status, "skipped");
  assert.equal(scans[1]?.skipReason, "host_disabled");
  assert.equal(scans[1]?.entries.length, 0);
  assert.equal(scans[2]?.status, "skipped");
  assert.equal(scans[2]?.skipReason, "path_unverified");
  assert.equal(scans[2]?.entries.length, 0);
});

test("query bounds reject oversized keywords and clamp limits", () => {
  assert.throws(() => parseMemoryIndexQuery({ q: "x".repeat(101) }), MemoryIndexQueryError);
  assert.throws(() => parseMemoryIndexQuery({ limit: "0" }), MemoryIndexQueryError);
  assert.throws(() => parseMemoryIndexQuery({ projectId: "x".repeat(101) }), MemoryIndexQueryError);
  const clamped = parseMemoryIndexQuery({ limit: "10000", provider: "Codex" });
  assert.equal(clamped.limit, MEMORY_INDEX_LIMITS.maxEntries);
  assert.equal(clamped.provider, "codex");
  const defaulted = parseMemoryIndexQuery({});
  assert.equal(defaulted.limit, MEMORY_INDEX_LIMITS.maxEntries);
  assert.equal(defaulted.q, null);
});

test("entry summaries are capped and exclude provenance bullets", () => {
  const markdown = [
    "## Long entry",
    "- source: docs/long.md",
    "- date: 2026-12-02",
    "- applies-to: long",
    "",
    "A".repeat(500),
  ].join("\n");
  const summary = projectMemoryEntrySummary(markdown, 1);
  assert.equal(summary.length, MEMORY_INDEX_LIMITS.maxSummaryChars);
  assert.ok(!summary.includes("docs/long.md"));
});
