import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import express from "express";
import { McpSkillsError } from "../src/mcpSkills/fsFence.js";
import { WorkItemRevisionConflictError } from "../src/pm/frontmatter.js";
import { MarkdownTrackerAdapter } from "../src/pm/markdownAdapter.js";
import type { WorkItemPatch } from "../src/pm/types.js";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-pm-work-item-v2-"));
process.env.CODEX_HUB_DATA = path.join(tempRoot, "data");

const dbMod = await import("../src/db.js");
const authMod = await import("../src/auth.js");
const { createPmRouter } = await import("../src/routes/pm.js");

after(() => {
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    /* ignore cleanup on Windows locks */
  }
});

function fixtureRepo(name: string): string {
  const repo = path.join(tempRoot, name);
  fs.mkdirSync(path.join(repo, ".sovrel", "issues"), { recursive: true });
  return repo;
}

function issuePath(repo: string, name: string): string {
  return path.join(repo, ".sovrel", "issues", name);
}

function card(fields: readonly string[], body = "Legacy card body.\n"): string {
  return `---\n${fields.join("\n")}\n---\n\n${body}`;
}

async function expectNoWrite(
  adapter: MarkdownTrackerAdapter,
  repo: string,
  ref: string,
  fileName: string,
  patch: WorkItemPatch,
  status: number,
  code?: string,
): Promise<void> {
  const filePath = issuePath(repo, fileName);
  const before = fs.readFileSync(filePath);
  await assert.rejects(
    () => adapter.updateItem(ref, patch),
    (error: unknown) =>
      error instanceof McpSkillsError &&
      error.status === status &&
      (code === undefined || error.code === code),
  );
  assert.deepEqual(fs.readFileSync(filePath), before);
}

test("WorkItem v2 reads legacy statuses/types plus inbox, cancelled, and task without rewriting", async () => {
  const repo = fixtureRepo("compatibility");
  const statuses = ["backlog", "ready", "in_progress", "review", "blocked", "done"];
  const types = ["epic", "feature", "bug", "chore", "doc"];
  for (let index = 0; index < statuses.length; index++) {
    fs.writeFileSync(
      issuePath(repo, `${String(10 + index).padStart(3, "0")}-legacy.md`),
      card([
        `id: MD-${String(10 + index).padStart(3, "0")}`,
        `title: Legacy ${statuses[index]}`,
        `type: ${types[index % types.length]}`,
        `phase: M6`,
        `status: ${statuses[index]}`,
        "priority: p2",
        "ownerFiles: []",
        "dependsOn: []",
        "parentRef: null",
        "githubIssue: null",
        "labels: []",
        "legacyUnknown:",
        "  nested: preserved",
        "  # comment belongs to the legacy fixture",
      ]),
      "utf8",
    );
  }
  fs.writeFileSync(
    issuePath(repo, "020-v2.md"),
    card([
      "id: MD-020",
      "title: Additive vocabulary",
      "type: task",
      "phase: M6",
      "status: inbox",
      "priority: p1",
      "ownerFiles: []",
      "dependsOn: []",
      "parentRef: null",
      "githubIssue: null",
      "labels: []",
    ]),
    "utf8",
  );
  fs.writeFileSync(
    issuePath(repo, "021-cancelled.md"),
    card([
      "id: MD-021",
      "title: Cancelled item",
      "type: task",
      "phase: M6",
      "status: cancelled",
      "priority: p3",
      "ownerFiles: []",
      "dependsOn: []",
      "parentRef: null",
      "githubIssue: null",
      "labels: []",
    ]),
    "utf8",
  );

  const adapter = new MarkdownTrackerAdapter(repo);
  const items = await adapter.listItems();
  assert.deepEqual(items.slice(0, 6).map((item) => item.status), statuses);
  assert.deepEqual(items.slice(0, 5).map((item) => item.type), types);
  assert.equal(items[6]?.status, "inbox");
  assert.equal(items[6]?.type, "task");
  assert.equal(items[7]?.status, "cancelled");
  assert.equal(items.every((item) => !item.diagnostics?.length), true);

  for (let index = 0; index < statuses.length; index++) {
    const fileName = `${String(10 + index).padStart(3, "0")}-legacy.md`;
    const before = fs.readFileSync(issuePath(repo, fileName));
    const after = await adapter.updateItem(`MD-${String(10 + index).padStart(3, "0")}`, {});
    assert.equal(after.status, statuses[index]);
    assert.deepEqual(fs.readFileSync(issuePath(repo, fileName)), before);
  }
});

test("lossless Markdown patch preserves BOM, CRLF, unknown YAML, comments, body, and trailing newline", async () => {
  const repo = fixtureRepo("lossless");
  const filePath = issuePath(repo, "001-lossless.md");
  const original = [
    "\uFEFF---",
    "id: MD-001",
    "title: Lossless fixture",
    "type: feature",
    "phase: M6",
    "status: backlog",
    "priority: p1",
    "ownerFiles: []",
    "dependsOn: []",
    "parentRef: null",
    "githubIssue: null",
    "customScalar: keep-me # preserve this comment",
    "customBlock:",
    "  nested:",
    "    answer: 42",
    "  items:",
    "    - alpha",
    "    - beta",
    "labels: [] # keep label comment",
    "---",
    "",
    "# Goal",
    "",
    "Body bytes stay put.",
    "",
    "- [ ] First check",
    "- [x] Second check",
    "",
  ].join("\r\n");
  fs.writeFileSync(filePath, original, "utf8");

  const adapter = new MarkdownTrackerAdapter(repo);
  const initial = await adapter.getItem("MD-001");
  assert.ok(initial?.contentDigest?.startsWith("sha256:"));
  assert.equal(fs.readFileSync(filePath, "utf8"), original);

  const updated = await adapter.updateItem("MD-001", {
    type: "task",
    status: "inbox",
    milestoneRef: "M6.2",
    startDate: "2026-12-13",
    dueDate: "2026-12-31T18:00:00Z",
    estimateMinutes: 90,
  });
  assert.equal(updated.type, "task");
  assert.equal(updated.status, "inbox");
  assert.equal(updated.milestoneRef, "M6.2");
  assert.equal(updated.startDate, "2026-12-13");
  assert.equal(updated.dueDate, "2026-12-31T18:00:00Z");
  assert.equal(updated.estimateMinutes, 90);

  const after = fs.readFileSync(filePath, "utf8");
  assert.ok(after.startsWith("\uFEFF---\r\n"));
  assert.equal(after.includes("customScalar: keep-me # preserve this comment\r\n"), true);
  assert.equal(after.includes("customBlock:\r\n  nested:\r\n    answer: 42\r\n"), true);
  assert.equal(after.includes("labels: [] # keep label comment\r\n"), true);
  assert.equal(after.includes("# Goal\r\n\r\nBody bytes stay put.\r\n"), true);
  assert.equal(after.endsWith("\r\n"), true);
  assert.equal(/(?<!\r)\n/.test(after), false);

  const beforeToggle = fs.readFileSync(filePath, "utf8");
  await adapter.updateItem("MD-001", { dodIndex: 0, dodChecked: true });
  const afterToggle = fs.readFileSync(filePath, "utf8");
  assert.equal(afterToggle, beforeToggle.replace("- [ ] First check", "- [x] First check"));

  await adapter.updateItem("MD-001", {
    milestoneRef: null,
    startDate: null,
    dueDate: null,
    estimateMinutes: null,
    keyResultRefs: [],
    labels: [],
  });
  const cleared = await adapter.getItem("MD-001");
  assert.equal(cleared?.milestoneRef, null);
  assert.equal(cleared?.startDate, null);
  assert.equal(cleared?.dueDate, null);
  assert.equal(cleared?.estimateMinutes, null);
  assert.deepEqual(cleared?.keyResultRefs, []);
  assert.deepEqual(cleared?.labels, []);

  const beforeNoop = fs.readFileSync(filePath, "utf8");
  const digest = cleared?.contentDigest;
  await adapter.updateItem("MD-001", {});
  assert.equal(fs.readFileSync(filePath, "utf8"), beforeNoop);
  assert.equal((await adapter.getItem("MD-001"))?.contentDigest, digest);

  await adapter.appendComment("MD-001", "Receipt appended without rewriting YAML.");
  const withComment = fs.readFileSync(filePath, "utf8");
  assert.ok(withComment.startsWith(beforeNoop));
  assert.match(withComment, /## Notes\r\n\r\nReceipt appended without rewriting YAML\.\r\n$/);
});

test("unknown enum values stay in source and produce diagnostics", async () => {
  const repo = fixtureRepo("diagnostics");
  const filePath = issuePath(repo, "001-diagnostics.md");
  fs.writeFileSync(
    filePath,
    card([
      "id: MD-001",
      "title: Diagnostic fixture",
      "type: unexpected-kind",
      "phase: M6",
      "status: parked",
      "priority: p2",
      "ownerFiles: []",
      "dependsOn: []",
      "parentRef: null",
      "githubIssue: null",
      "labels: []",
    ]),
    "utf8",
  );

  const adapter = new MarkdownTrackerAdapter(repo);
  const item = await adapter.getItem("MD-001");
  assert.equal(item?.status, "backlog");
  assert.equal(item?.type, "feature");
  assert.deepEqual(
    item?.diagnostics?.map((diagnostic) => [diagnostic.code, diagnostic.field, diagnostic.value]),
    [
      ["unknown_type", "type", "unexpected-kind"],
      ["unknown_status", "status", "parked"],
    ],
  );

  await adapter.updateItem("MD-001", { title: "Diagnostic fixture edited" });
  const raw = fs.readFileSync(filePath, "utf8");
  assert.match(raw, /type: unexpected-kind/);
  assert.match(raw, /status: parked/);
  const edited = await adapter.getItem("MD-001");
  assert.equal(edited?.diagnostics?.length, 2);
});

test("patch validation fails closed for dates, estimates, KR refs, enum values, and dependency cycles", async () => {
  const repo = fixtureRepo("validation");
  fs.mkdirSync(path.join(repo, "docs", "okr"), { recursive: true });
  fs.writeFileSync(path.join(repo, "docs", "okr", "2027-Q1.md"), "# 2027 Q1\n\n- KR-01 Preserve evidence.\n", "utf8");
  const firstPath = issuePath(repo, "001-first.md");
  fs.writeFileSync(
    firstPath,
    card([
      "id: MD-001",
      "title: First",
      "type: feature",
      "phase: M6",
      "status: ready",
      "priority: p1",
      "ownerFiles: []",
      "dependsOn:",
      "  - MD-002",
      "parentRef: null",
      "githubIssue: null",
      "labels: []",
    ]),
    "utf8",
  );
  const secondPath = issuePath(repo, "002-second.md");
  fs.writeFileSync(
    secondPath,
    card([
      "id: MD-002",
      "title: Second",
      "type: task",
      "phase: M6",
      "status: ready",
      "priority: p2",
      "ownerFiles: []",
      "dependsOn: []",
      "parentRef: null",
      "githubIssue: null",
      "labels: []",
    ]),
    "utf8",
  );

  const adapter = new MarkdownTrackerAdapter(repo);
  await expectNoWrite(
    adapter,
    repo,
    "MD-002",
    "002-second.md",
    { startDate: "2026-02-30" },
    400,
    "validation_failed",
  );
  await expectNoWrite(
    adapter,
    repo,
    "MD-002",
    "002-second.md",
    { dueDate: "2026-12-31T25:00:00Z" },
    400,
    "validation_failed",
  );
  await expectNoWrite(
    adapter,
    repo,
    "MD-002",
    "002-second.md",
    { estimateMinutes: -1 },
    400,
    "validation_failed",
  );
  await expectNoWrite(
    adapter,
    repo,
    "MD-002",
    "002-second.md",
    { keyResultRefs: ["KR-99"] },
    400,
    "validation_failed",
  );
  await expectNoWrite(
    adapter,
    repo,
    "MD-002",
    "002-second.md",
    { status: "unknown-state" },
    400,
    "validation_failed",
  );
  await expectNoWrite(
    adapter,
    repo,
    "MD-002",
    "002-second.md",
    { dependsOn: ["MD-001"] },
    409,
    "dependency_cycle",
  );

  const known = await adapter.updateItem("MD-002", {
    keyResultRefs: ["KR-01"],
    estimateMinutes: 0,
  });
  assert.deepEqual(known.keyResultRefs, ["KR-01"]);
  assert.equal(known.estimateMinutes, 0);
});

test("stale revision returns 409 evidence and preserves both attempted patch and current content", async () => {
  const repo = fixtureRepo("revision");
  const filePath = issuePath(repo, "001-revision.md");
  const original = card([
    "id: MD-001",
    "title: Original title",
    "type: feature",
    "phase: M6",
    "status: review",
    "priority: p1",
    "ownerFiles: []",
    "dependsOn: []",
    "parentRef: null",
    "githubIssue: null",
    "labels: []",
    "unknownBlock:",
    "  nested: preserved",
  ]);
  fs.writeFileSync(filePath, original, "utf8");

  const adapter = new MarkdownTrackerAdapter(repo);
  const observed = await adapter.getItem("MD-001");
  const staleDigest = observed?.contentDigest;
  const staleUpdatedAt = observed?.updatedAt;
  assert.ok(staleDigest);
  assert.equal(typeof staleUpdatedAt, "number");

  const external = original.replace("title: Original title", "title: External editor title");
  fs.writeFileSync(filePath, external, "utf8");

  await assert.rejects(
    () =>
      adapter.updateItem("MD-001", {
        title: "Attempted local title",
        status: "done",
        expectedDigest: staleDigest,
        expectedUpdatedAt: staleUpdatedAt,
      }),
    (error: unknown) => {
      assert.ok(error instanceof WorkItemRevisionConflictError);
      assert.equal(error.status, 409);
      assert.equal(error.code, "revision_conflict");
      assert.equal(error.details.expectedDigest, staleDigest);
      assert.equal(error.details.expectedUpdatedAt, staleUpdatedAt);
      assert.match(error.details.currentContent ?? "", /External editor title/);
      assert.equal(error.details.attemptedPatch.title, "Attempted local title");
      assert.equal(error.details.attemptedPatch.status, "done");
      assert.equal(error.details.truncated, false);
      return true;
    },
  );
  assert.equal(fs.readFileSync(filePath, "utf8"), external);

  const legacy = await adapter.updateItem("MD-001", { title: "Legacy client title" });
  assert.equal(legacy.title, "Legacy client title");
  const afterLegacy = fs.readFileSync(filePath, "utf8");
  assert.equal(afterLegacy, external.replace("title: External editor title", "title: Legacy client title"));
});

test("HTTP WorkItem patch keeps legacy clients compatible and returns revision conflict details", async () => {
  const repo = fixtureRepo("http");
  const filePath = issuePath(repo, "001-http.md");
  const original = card([
    "id: MD-001",
    "title: HTTP fixture",
    "type: feature",
    "phase: M6",
    "status: ready",
    "priority: p1",
    "ownerFiles: []",
    "dependsOn: []",
    "parentRef: null",
    "githubIssue: null",
    "labels: []",
  ]);
  fs.writeFileSync(filePath, original, "utf8");

  const user = dbMod.createUser({
    id: "u-pm-v2-http",
    username: "pm_v2_http",
    passwordHash: authMod.hashPassword("pw-123456"),
    role: "admin",
  });
  dbMod.insertHost(user.id, "local", { name: "Local", kind: "local", enabled: true });
  dbMod.insertProject(user.id, "proj-pm-v2-http", "PM v2 HTTP Project");
  dbMod.insertWorkspace({
    id: "ws-pm-v2-http",
    userId: user.id,
    projectId: "proj-pm-v2-http",
    hostId: "local",
    cwd: repo,
    branch: "main",
    kind: "checkout",
    parentWorkspaceId: null,
  });
  dbMod.savePathMapping({
    userId: user.id,
    hostId: "local",
    workspaceId: "ws-pm-v2-http",
    localRoot: repo,
    hostRoot: repo,
    state: "verified",
    platform: process.platform === "win32" ? "win32" : "posix",
    caseSensitivity: process.platform === "win32" ? "insensitive" : "sensitive",
    homePath: os.homedir(),
    verifiedAt: Date.now(),
    errorCode: null,
    error: null,
  });
  const { setProjectDefinitionWorkspace } = await import("../src/db/pmBindings.js");
  setProjectDefinitionWorkspace(user.id, "proj-pm-v2-http", "ws-pm-v2-http");

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const cookieHeader = String(req.headers.cookie ?? "");
    const cookies: Record<string, string> = {};
    for (const part of cookieHeader.split(";")) {
      const index = part.indexOf("=");
      if (index > 0) cookies[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
    }
    (req as { cookies?: Record<string, string> }).cookies = cookies;
    next();
  });
  app.use("/api/projects/:id/pm", createPmRouter());
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const cookie = `ch_session=${authMod.createSessionToken(user.id)}`;

  try {
    const getResponse = await fetch(
      `${baseUrl}/api/projects/proj-pm-v2-http/pm/items/MD-001`,
      { headers: { cookie } },
    );
    assert.equal(getResponse.status, 200);
    const observed = (await getResponse.json()) as {
      item: { contentDigest: string; updatedAt: number; status: string };
    };
    assert.match(observed.item.contentDigest, /^sha256:[a-f0-9]{64}$/);

    const external = original.replace("title: HTTP fixture", "title: HTTP external edit");
    fs.writeFileSync(filePath, external, "utf8");
    const conflictResponse = await fetch(
      `${baseUrl}/api/projects/proj-pm-v2-http/pm/items/MD-001`,
      {
        method: "PATCH",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          title: "HTTP attempted edit",
          status: "done",
          expectedDigest: observed.item.contentDigest,
          expectedUpdatedAt: observed.item.updatedAt,
        }),
      },
    );
    assert.equal(conflictResponse.status, 409);
    const conflict = (await conflictResponse.json()) as {
      error: {
        code: string;
        details: {
          attemptedPatch: { title: string; status: string };
          currentContent: string;
          currentDigest: string;
        };
      };
    };
    assert.equal(conflict.error.code, "revision_conflict");
    assert.equal(conflict.error.details.attemptedPatch.title, "HTTP attempted edit");
    assert.equal(conflict.error.details.attemptedPatch.status, "done");
    assert.match(conflict.error.details.currentContent, /HTTP external edit/);
    assert.notEqual(conflict.error.details.currentDigest, observed.item.contentDigest);
    assert.equal(fs.readFileSync(filePath, "utf8"), external);

    const legacyResponse = await fetch(
      `${baseUrl}/api/projects/proj-pm-v2-http/pm/items/MD-001`,
      {
        method: "PATCH",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ status: "cancelled" }),
      },
    );
    assert.equal(legacyResponse.status, 200);
    const legacy = (await legacyResponse.json()) as { item: { status: string; title: string } };
    assert.equal(legacy.item.status, "cancelled");
    assert.equal(legacy.item.title, "HTTP external edit");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
