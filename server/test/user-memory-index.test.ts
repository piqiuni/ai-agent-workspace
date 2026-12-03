import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  MEMORY_INDEX_LIMITS,
  buildMemoryIndexResponse,
  planMemoryIndexWorkspaces,
  scanMemoryIndexWorkspaces,
  type MemoryIndexHostInput,
  type MemoryIndexMappingInput,
  type MemoryIndexQuery,
  type MemoryIndexResponse,
  type MemoryIndexWorkspaceInput,
} from "../src/memoryIndex.js";
import {
  USER_MEMORY_INDEX_LIMITS,
  UserMemoryIndexError,
  applyUserMemoryIndex,
  buildUserMemoryIndex,
  inspectUserMemoryIndex,
  userMemoryIndexRelativePath,
  userMemoryIndexPath,
  userMemoryScopeId,
} from "../src/userMemoryIndex.js";

const USER = "user-a";
const OTHER_USER = "user-b";

interface Fixture {
  workspace: MemoryIndexWorkspaceInput;
  host: MemoryIndexHostInput;
  mapping: MemoryIndexMappingInput;
}

function tempRoot(t: test.TestContext, label: string): string {
  const root = path.join(os.tmpdir(), `user-memory-${label}-${crypto.randomUUID()}`);
  fs.mkdirSync(root, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function mappingFor(root: string, state = "verified"): MemoryIndexMappingInput {
  return {
    state,
    hostRoot: root,
    platform: process.platform === "win32" ? "win32" : "posix",
    caseSensitivity: process.platform === "win32" ? "insensitive" : "sensitive",
    homePath: null,
  };
}

function localHost(id: string, userId = USER): MemoryIndexHostInput {
  return {
    id,
    userId,
    config: { name: `Host ${id}`, kind: "local", enabled: true },
  };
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

function fixture(
  workspaceId: string,
  projectId: string,
  hostId: string,
  root: string,
  userId = USER,
): Fixture {
  return {
    workspace: workspace(workspaceId, userId, projectId, hostId, root),
    host: localHost(hostId, userId),
    mapping: mappingFor(root),
  };
}

function writeMemory(
  root: string,
  entries: Array<{ title: string; date: string; appliesTo: string; body: string }>,
): void {
  const text = entries
    .map((entry) =>
      [
        `## ${entry.title}`,
        "- source: docs/progress.md",
        `- date: ${entry.date}`,
        `- applies-to: ${entry.appliesTo}`,
        "",
        entry.body,
      ].join("\n"),
    )
    .join("\n\n");
  fs.writeFileSync(path.join(root, "PROJECT_MEMORY.md"), text);
}

function query(): MemoryIndexQuery {
  return {
    projectId: null,
    hostId: null,
    provider: null,
    q: null,
    limit: MEMORY_INDEX_LIMITS.maxEntries,
  };
}

async function indexFor(fixtures: Fixture[], userId = USER): Promise<MemoryIndexResponse> {
  const plans = planMemoryIndexWorkspaces(
    userId,
    fixtures.map((entry) => entry.workspace),
    fixtures.map((entry) => entry.host),
    (workspaceId) => fixtures.find((entry) => entry.workspace.id === workspaceId)?.mapping ?? null,
  );
  const scans = await scanMemoryIndexWorkspaces(plans);
  return buildMemoryIndexResponse({ query: query(), scans });
}

test("user index references only verified enabled workspaces and never copies bodies", async (t) => {
  const rootVerified = tempRoot(t, "verified");
  const rootDisabled = tempRoot(t, "disabled");
  const rootUnverified = tempRoot(t, "unverified");
  const rootForeign = tempRoot(t, "foreign");
  writeMemory(rootVerified, [
    {
      title: "Gateway lifecycle",
      date: "2026-12-01",
      appliesTo: "gateway",
      body: "BODY-TEXT-ALPHA",
    },
    {
      title: "PWA cache claim",
      date: "2026-11-01",
      appliesTo: "pwa",
      body: "BODY-TEXT-ALPHA-STALE",
    },
  ]);
  writeMemory(rootDisabled, [
    {
      title: "Disabled decision",
      date: "2026-12-02",
      appliesTo: "disabled",
      body: "BODY-TEXT-BETA",
    },
  ]);
  writeMemory(rootUnverified, [
    {
      title: "Unverified decision",
      date: "2026-12-02",
      appliesTo: "unverified",
      body: "BODY-TEXT-GAMMA",
    },
  ]);
  writeMemory(rootForeign, [
    {
      title: "Foreign decision",
      date: "2026-12-02",
      appliesTo: "foreign",
      body: "BODY-TEXT-DELTA",
    },
  ]);

  const fixtures: Fixture[] = [
    fixture("ws-a", "project-a", "h-local", rootVerified),
    {
      workspace: workspace("ws-off", USER, "project-a", "h-off", rootDisabled),
      host: { id: "h-off", userId: USER, config: { name: "Disabled", kind: "local", enabled: false } },
      mapping: mappingFor(rootDisabled),
    },
    {
      workspace: workspace("ws-unverified", USER, "project-a", "h-local", rootUnverified),
      host: localHost("h-local"),
      mapping: mappingFor(rootUnverified, "pending"),
    },
    {
      workspace: workspace("ws-foreign", OTHER_USER, "project-b", "h-local", rootForeign),
      host: localHost("h-local"),
      mapping: mappingFor(rootForeign),
    },
  ];
  const index = await indexFor(fixtures);
  const preview = buildUserMemoryIndex({
    index,
    projectNames: new Map([["project-a", "Alpha"]]),
  });

  assert.equal(preview.entries.length, 2);
  assert.deepEqual(
    preview.generatedFrom.workspaces.map((entry) => entry.workspaceId),
    ["ws-a"],
  );
  assert.deepEqual(
    preview.generatedFrom.excluded.map((entry) => entry.skipReason).sort(),
    ["cross_user", "host_disabled", "path_unverified"],
  );
  assert.ok(!preview.markdown.includes("BODY-TEXT"));
  assert.ok(!preview.markdown.includes(rootDisabled));
  assert.ok(!preview.markdown.includes(rootUnverified));
  assert.ok(!preview.markdown.includes(rootForeign));
  assert.ok(preview.markdown.includes("## Alpha / Host h-local / ws-a"));
  assert.ok(preview.markdown.includes("ws-a:project_memory:1"));
  assert.ok(preview.markdown.includes("PROJECT_MEMORY.md#L1"));
  assert.ok(preview.markdown.includes("Gateway lifecycle"));
  assert.ok(!Object.hasOwn(preview.entries[0] ?? {}, "summary"));
});

test("user index is line and byte bounded, deterministic and hashes its Markdown", async (t) => {
  const fixtures: Fixture[] = [];
  for (let workspaceIndex = 0; workspaceIndex < 32; workspaceIndex += 1) {
    const root = tempRoot(t, `bulk-${workspaceIndex}`);
    writeMemory(
      root,
      Array.from({ length: 4 }, (_, entryIndex) => ({
        title: `Entry ${workspaceIndex}-${entryIndex + 1}`,
        date: "2026-12-02",
        appliesTo: `topic-${entryIndex + 1}`,
        body: `Body ${workspaceIndex}-${entryIndex + 1}`,
      })),
    );
    fixtures.push(fixture(`ws-${workspaceIndex}`, `project-${workspaceIndex % 2}`, `h-${workspaceIndex}`, root));
  }
  const index = await indexFor(fixtures);
  const projectNames = new Map([
    ["project-0", "Alpha"],
    ["project-1", "Beta"],
  ]);
  const first = buildUserMemoryIndex({ index, projectNames });
  const second = buildUserMemoryIndex({ index, projectNames });

  assert.equal(first.hash, second.hash);
  assert.equal(first.markdown, second.markdown);
  assert.equal(first.hash, crypto.createHash("sha256").update(first.markdown).digest("hex"));
  assert.ok(first.stats.lines <= USER_MEMORY_INDEX_LIMITS.maxLines);
  assert.ok(first.stats.bytes <= USER_MEMORY_INDEX_LIMITS.maxBytes);
  assert.equal(first.stats.truncated, true);
  assert.ok(first.stats.omittedEntries > 0);
  assert.ok(first.markdown.includes("_Truncated:"));
});

test("apply requires explicit confirmation and the reviewed baseline", async (t) => {
  const dataDir = tempRoot(t, "apply");
  const markdown = "# MEMORY\n\n<!-- codex-hub:user-memory-index -->\n_No entries._\n";

  await assert.rejects(
    applyUserMemoryIndex({
      dataDir,
      userId: USER,
      confirm: false,
      baselineHash: "missing",
      markdown,
    }),
    (error: unknown) =>
      error instanceof UserMemoryIndexError && error.code === "confirm_required",
  );
  await assert.rejects(
    applyUserMemoryIndex({
      dataDir,
      userId: USER,
      confirm: true,
      baselineHash: "not-a-hash",
      markdown,
    }),
    (error: unknown) =>
      error instanceof UserMemoryIndexError && error.code === "invalid_baseline",
  );

  const receipt = await applyUserMemoryIndex({
    dataDir,
    userId: USER,
    confirm: true,
    baselineHash: "missing",
    markdown,
    entryCount: 0,
  });
  assert.equal(receipt.applied, true);
  assert.equal(receipt.audit.previouslyPresent, false);
  assert.equal(receipt.audit.oldHash, null);
  assert.equal(receipt.audit.newHash, crypto.createHash("sha256").update(markdown).digest("hex"));
  const target = userMemoryIndexPath(dataDir, USER);
  assert.equal(fs.readFileSync(target, "utf8"), markdown);
  assert.equal(
    inspectUserMemoryIndex(dataDir, USER).relativePath,
    userMemoryIndexRelativePath(USER),
  );
  assert.ok(!inspectUserMemoryIndex(dataDir, USER).relativePath.includes(dataDir));
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(target).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(target)).mode & 0o777, 0o700);
  }
  assert.equal(fs.readdirSync(path.dirname(target)).filter((name) => name.endsWith(".tmp")).length, 0);

  await assert.rejects(
    applyUserMemoryIndex({
      dataDir,
      userId: USER,
      confirm: true,
      baselineHash: "missing",
      markdown,
    }),
    (error: unknown) =>
      error instanceof UserMemoryIndexError &&
      error.code === "baseline_mismatch" &&
      error.status === 409 &&
      error.currentHash === receipt.audit.newHash,
  );

  await assert.rejects(
    applyUserMemoryIndex({
      dataDir,
      userId: USER,
      confirm: true,
      baselineHash: receipt.audit.newHash,
      markdown,
      expectedIndexHash: "0".repeat(64),
    }),
    (error: unknown) =>
      error instanceof UserMemoryIndexError && error.code === "index_changed",
  );
});

test("concurrent applies with one baseline let exactly one writer win", async (t) => {
  const dataDir = tempRoot(t, "concurrent");
  const markdown = "# MEMORY\n\n<!-- codex-hub:user-memory-index -->\n";
  const results = await Promise.allSettled([
    applyUserMemoryIndex({
      dataDir,
      userId: USER,
      confirm: true,
      baselineHash: "missing",
      markdown,
    }),
    applyUserMemoryIndex({
      dataDir,
      userId: USER,
      confirm: true,
      baselineHash: "missing",
      markdown,
    }),
  ]);
  const fulfilled = results.filter((result) => result.status === "fulfilled");
  const rejected = results.filter((result) => result.status === "rejected");
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  const reason = (rejected[0] as PromiseRejectedResult).reason;
  assert.ok(reason instanceof UserMemoryIndexError);
  assert.equal(reason.code, "baseline_mismatch");
});

test("two Gateway users write independent indexes scoped to their own Workspaces", async (t) => {
  const dataDir = tempRoot(t, "two-users");
  const rootA = tempRoot(t, "two-a");
  const rootB = tempRoot(t, "two-b");
  writeMemory(rootA, [
    {
      title: "Alpha decision",
      date: "2026-12-01",
      appliesTo: "alpha",
      body: "ALPHA-BODY",
    },
  ]);
  writeMemory(rootB, [
    {
      title: "Beta decision",
      date: "2026-12-02",
      appliesTo: "beta",
      body: "BETA-BODY",
    },
  ]);
  const indexA = await indexFor(
    [fixture("ws-a", "project-a", "h-a", rootA)],
    USER,
  );
  const indexB = await indexFor(
    [fixture("ws-b", "project-b", "h-b", rootB, OTHER_USER)],
    OTHER_USER,
  );
  const previewA = buildUserMemoryIndex({
    index: indexA,
    projectNames: new Map([["project-a", "Alpha"]]),
  });
  const previewB = buildUserMemoryIndex({
    index: indexB,
    projectNames: new Map([["project-b", "Beta"]]),
  });

  const targetA = userMemoryIndexPath(dataDir, USER);
  const targetB = userMemoryIndexPath(dataDir, OTHER_USER);
  assert.notEqual(targetA, targetB);
  assert.notEqual(userMemoryScopeId(USER), userMemoryScopeId(OTHER_USER));
  assert.equal(inspectUserMemoryIndex(dataDir, OTHER_USER).present, false);

  const receiptA = await applyUserMemoryIndex({
    dataDir,
    userId: USER,
    confirm: true,
    baselineHash: "missing",
    markdown: previewA.markdown,
  });
  const beforeB = inspectUserMemoryIndex(dataDir, OTHER_USER);
  assert.equal(beforeB.present, false);
  assert.equal(beforeB.hash, "missing");
  assert.notEqual(
    beforeB.relativePath,
    inspectUserMemoryIndex(dataDir, USER).relativePath,
  );
  const receiptB = await applyUserMemoryIndex({
    dataDir,
    userId: OTHER_USER,
    confirm: true,
    baselineHash: "missing",
    markdown: previewB.markdown,
  });

  const fileA = fs.readFileSync(targetA, "utf8");
  const fileB = fs.readFileSync(targetB, "utf8");
  assert.equal(fileA, previewA.markdown);
  assert.equal(fileB, previewB.markdown);
  assert.ok(fileA.includes("Alpha decision"));
  assert.ok(!fileA.includes("Beta decision"));
  assert.ok(!fileA.includes("BETA-BODY"));
  assert.ok(fileB.includes("Beta decision"));
  assert.ok(!fileB.includes("Alpha decision"));
  assert.ok(!fileB.includes("ALPHA-BODY"));
  assert.equal(inspectUserMemoryIndex(dataDir, USER).hash, receiptA.audit.newHash);
  assert.equal(inspectUserMemoryIndex(dataDir, OTHER_USER).hash, receiptB.audit.newHash);

  // The second user can re-apply their own file without touching the first.
  const receiptB2 = await applyUserMemoryIndex({
    dataDir,
    userId: OTHER_USER,
    confirm: true,
    baselineHash: receiptB.audit.newHash,
    markdown: previewB.markdown,
  });
  assert.equal(receiptB2.audit.oldHash, receiptB.audit.newHash);
  assert.equal(fs.readFileSync(targetA, "utf8"), previewA.markdown);
});

test("a legacy global index is ignored and never locks out a user", async (t) => {
  const dataDir = tempRoot(t, "legacy");
  const legacyDir = path.join(dataDir, "memory");
  fs.mkdirSync(legacyDir, { recursive: true });
  const legacy = "# MEMORY\n\nlegacy global index\n";
  fs.writeFileSync(path.join(legacyDir, "MEMORY.md"), legacy);
  fs.writeFileSync(
    path.join(legacyDir, "MEMORY.md.owner"),
    `${JSON.stringify({ userId: OTHER_USER, createdAt: Date.now() })}\n`,
  );

  assert.equal(inspectUserMemoryIndex(dataDir, USER).present, false);
  const markdown = "# MEMORY\n\n<!-- codex-hub:user-memory-index -->\n";
  await applyUserMemoryIndex({
    dataDir,
    userId: USER,
    confirm: true,
    baselineHash: "missing",
    markdown,
  });
  assert.equal(fs.readFileSync(path.join(legacyDir, "MEMORY.md"), "utf8"), legacy);
  assert.equal(fs.readFileSync(userMemoryIndexPath(dataDir, USER), "utf8"), markdown);
});

test("per-user memory directories reject symlinks and escapes", async (t) => {
  const dataDir = tempRoot(t, "symlink-data");
  const outside = tempRoot(t, "symlink-outside");
  const memoryDir = path.join(dataDir, "memory");
  fs.mkdirSync(memoryDir, { recursive: true });
  const usersLink = path.join(memoryDir, "users");
  fs.symlinkSync(outside, usersLink, process.platform === "win32" ? "junction" : "dir");
  fs.writeFileSync(path.join(outside, "MEMORY.md"), "SECRET-INDEX\n");
  t.after(() => {
    try {
      fs.unlinkSync(usersLink);
    } catch {
      /* temp cleanup also removes the junction */
    }
  });

  await assert.rejects(
    applyUserMemoryIndex({
      dataDir,
      userId: USER,
      confirm: true,
      baselineHash: "missing",
      markdown: "# MEMORY\n",
    }),
    (error: unknown) =>
      error instanceof UserMemoryIndexError && error.code === "path_unsafe",
  );
  const unsafeState = inspectUserMemoryIndex(dataDir, USER);
  assert.equal(unsafeState.state, "unsafe");
  assert.equal(unsafeState.present, false);
  assert.equal(fs.readFileSync(path.join(outside, "MEMORY.md"), "utf8"), "SECRET-INDEX\n");

  const scopeDataDir = tempRoot(t, "scope-symlink-data");
  const scopeOutside = tempRoot(t, "scope-symlink-outside");
  fs.mkdirSync(path.join(scopeDataDir, "memory", "users"), { recursive: true });
  const scopeLink = path.join(
    scopeDataDir,
    "memory",
    "users",
    userMemoryScopeId(USER),
  );
  fs.symlinkSync(
    scopeOutside,
    scopeLink,
    process.platform === "win32" ? "junction" : "dir",
  );
  fs.writeFileSync(path.join(scopeOutside, "MEMORY.md"), "SECRET-SCOPE\n");
  t.after(() => {
    try {
      fs.unlinkSync(scopeLink);
    } catch {
      /* temp cleanup also removes the junction */
    }
  });

  await assert.rejects(
    applyUserMemoryIndex({
      dataDir: scopeDataDir,
      userId: USER,
      confirm: true,
      baselineHash: "missing",
      markdown: "# MEMORY\n",
    }),
    (error: unknown) =>
      error instanceof UserMemoryIndexError && error.code === "path_unsafe",
  );
  const unsafeScopeState = inspectUserMemoryIndex(scopeDataDir, USER);
  assert.equal(unsafeScopeState.state, "unsafe");
  assert.equal(unsafeScopeState.present, false);
  assert.equal(
    fs.readFileSync(path.join(scopeOutside, "MEMORY.md"), "utf8"),
    "SECRET-SCOPE\n",
  );
});

test("apply never reads or writes a user home directory", async (t) => {
  const dataDir = tempRoot(t, "home-data");
  const home = tempRoot(t, "home");
  fs.writeFileSync(path.join(home, "MEMORY.md"), "HOME-INDEX\n");
  const previousHome = process.env.HOME;
  const previousProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousProfile;
  });

  const markdown = "# MEMORY\n\n<!-- codex-hub:user-memory-index -->\n";
  await applyUserMemoryIndex({
    dataDir,
    userId: USER,
    confirm: true,
    baselineHash: "missing",
    markdown,
  });
  assert.equal(fs.readFileSync(path.join(home, "MEMORY.md"), "utf8"), "HOME-INDEX\n");
  assert.deepEqual(fs.readdirSync(home), ["MEMORY.md"]);
  assert.ok(userMemoryIndexPath(dataDir, USER).startsWith(path.resolve(dataDir)));
  assert.ok(!userMemoryIndexPath(dataDir, USER).startsWith(path.resolve(home)));
});
