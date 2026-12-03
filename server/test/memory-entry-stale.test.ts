import assert from "node:assert/strict";
import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import express from "express";
import type { HostPathSemantics } from "../src/contracts.js";
import { memoryContentHash, parseProjectMemory } from "../src/memoryScope.js";

// Load the adapter only after the data directory is isolated: the SSH transport
// imported by the writer resolves CODEX_HUB_DATA at module load time.
const dataDir = path.join(os.tmpdir(), `memory-entry-stale-db-${crypto.randomUUID()}`);
fs.mkdirSync(dataDir, { recursive: true });
process.env.CODEX_HUB_DATA = dataDir;
const { applyEntryStale, buildEntryStaleIntent, MemoryEntryEditError } = await import(
  "../src/memoryEntryEdit.js"
);

after(async () => {
  try {
    const { db } = await import("../src/db.js");
    db.close();
  } catch {
    /* the fixture database may already be closed */
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function semantics(): HostPathSemantics {
  return {
    platform: process.platform === "win32" ? "win32" : "posix",
    caseSensitivity: process.platform === "win32" ? "insensitive" : "sensitive",
    homePath: os.homedir(),
  };
}

function tempRoot(t: test.TestContext, label: string): string {
  const root = path.join(os.tmpdir(), `memory-entry-stale-${label}-${crypto.randomUUID()}`);
  fs.mkdirSync(root, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function scope(root: string) {
  return {
    workspaceId: "workspace-a",
    projectId: "project-a",
    hostId: "host-a",
    root,
    semantics: semantics(),
  };
}

function localHost() {
  return { name: "memory entry fixture", kind: "local" };
}

const BEFORE = [
  "# PROJECT MEMORY",
  "",
  "## First entry",
  "- source: docs/progress.md",
  "- date: 2026-12-01",
  "- applies-to: alpha",
  "",
  "BODY-ALPHA-LINE-1",
  "BODY-ALPHA-LINE-2",
  "",
  "## Second entry",
  "- source: docs/adr/0009-entry-stale.md",
  "- date: 2026-12-02",
  "- applies-to: beta",
  "",
  "BODY-BETA-LINE-1",
  "BODY-BETA-LINE-2",
  "",
].join("\n");

function writeMemory(root: string, text: string): string {
  const target = path.join(root, "PROJECT_MEMORY.md");
  fs.writeFileSync(target, text);
  return target;
}

function readMemory(root: string): string {
  return fs.readFileSync(path.join(root, "PROJECT_MEMORY.md"), "utf8");
}

test("entry stale intent changes only metadata and apply requires a reviewed hash", async (t) => {
  const root = tempRoot(t, "apply");
  const target = writeMemory(root, BEFORE);

  const intent = await buildEntryStaleIntent(
    localHost(),
    scope(root),
    {
      entryId: "project_memory:2",
      reason: "superseded by docs/adr/0010-entry-revision.md",
      line: 11,
    },
  );
  assert.equal(intent.revision, "memory-entry-stale-intent-v1");
  assert.equal(intent.targetEntryId, "project_memory:2");
  assert.equal(intent.entry.title, "Second entry");
  assert.equal(intent.entry.status, "active");
  assert.equal(intent.baselineHash, memoryContentHash(BEFORE));
  assert.equal(intent.baseline.state, "present");
  assert.equal(intent.apply, "blocked");
  assert.equal(intent.writeAuthority, "none");
  assert.equal(intent.automaticWrite, false);
  assert.equal(intent.patch.changed, true);
  assert.deepEqual(
    intent.patch.changes.map((change) => [change.kind, change.after]),
    [
      ["added", "- status: stale"],
      ["added", "- stale-reason: superseded by docs/adr/0010-entry-revision.md"],
    ],
  );
  assert.equal(intent.diff.changed, true);
  assert.equal(readMemory(root), BEFORE);

  const receipt = await applyEntryStale(
    localHost(),
    scope(root),
    {
      entryId: "project_memory:2",
      reason: "superseded by docs/adr/0010-entry-revision.md",
      line: 11,
      confirm: true,
      baselineHash: intent.baselineHash,
      intentHash: intent.intentHash,
    },
  );
  assert.equal(receipt.revision, "memory-entry-stale-apply-v1");
  assert.equal(receipt.applied, true);
  assert.equal(receipt.unchanged, false);
  assert.equal(receipt.confirmation, "explicit_user_confirmation");
  assert.equal(receipt.automaticWrite, false);
  assert.equal(receipt.entry.id, "project_memory:2");
  assert.equal(receipt.entry.status, "stale");
  assert.equal(receipt.audit.oldHash, intent.baselineHash);
  assert.equal(receipt.audit.otherLinesPreserved, true);

  const expected = BEFORE.replace(
    "- applies-to: beta\n",
    [
      "- applies-to: beta",
      "- status: stale",
      "- stale-reason: superseded by docs/adr/0010-entry-revision.md",
      "",
    ].join("\n"),
  );
  assert.equal(readMemory(root), expected);
  assert.equal(readMemory(root).includes("BODY-ALPHA-LINE-1\nBODY-ALPHA-LINE-2"), true);
  assert.equal(readMemory(root).includes("BODY-BETA-LINE-1\nBODY-BETA-LINE-2"), true);
  assert.deepEqual(
    fs.readdirSync(root).filter((entry) => entry.includes(".tmp")),
    [],
  );
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  }

  const parsed = parseProjectMemory(readMemory(root));
  assert.equal(parsed.entries[1]?.status, "stale");
  assert.equal(
    parsed.entries[1]?.staleReason,
    "superseded by docs/adr/0010-entry-revision.md",
  );
});

test("stale reason bounds and hash guards reject without writing", async (t) => {
  const root = tempRoot(t, "bounds");
  writeMemory(root, BEFORE);

  for (const reason of ["x".repeat(501), "bad\u0001reason"]) {
    const error = await buildEntryStaleIntent(localHost(), scope(root), {
      entryId: "project_memory:1",
      reason,
    }).catch((cause: unknown) => cause);
    assert.ok(error instanceof MemoryEntryEditError);
    assert.equal(error.code, "invalid_reason");
    assert.equal(error.status, 400);
  }
  assert.equal(readMemory(root), BEFORE);

  const invalidBaseline = await applyEntryStale(
    localHost(),
    scope(root),
    {
      entryId: "project_memory:1",
      confirm: true,
      baselineHash: "not-a-hash",
    },
  ).catch((cause: unknown) => cause);
  assert.ok(invalidBaseline instanceof MemoryEntryEditError);
  assert.equal(invalidBaseline.code, "baseline_invalid");
  assert.equal(readMemory(root), BEFORE);

  const intent = await buildEntryStaleIntent(localHost(), scope(root), {
    entryId: "project_memory:1",
  });
  const wrongIntent = await applyEntryStale(
    localHost(),
    scope(root),
    {
      entryId: "project_memory:1",
      confirm: true,
      baselineHash: intent.baselineHash,
      intentHash: memoryContentHash("different"),
    },
  ).catch((cause: unknown) => cause);
  assert.ok(wrongIntent instanceof MemoryEntryEditError);
  assert.equal(wrongIntent.code, "intent_mismatch");
  assert.equal(readMemory(root), BEFORE);
});

test("CRLF documents keep body and neighboring bytes exact", async (t) => {
  const root = tempRoot(t, "crlf");
  const before = [
    "# PROJECT MEMORY",
    "",
    "## CRLF entry",
    "- source: docs/progress.md",
    "- date: 2026-12-02",
    "- applies-to: crlf",
    "",
    "BODY-LINE-ONE",
    "BODY-LINE-TWO",
    "",
    "## Neighbor",
    "- source: docs/progress.md",
    "- date: 2026-12-02",
    "- applies-to: neighbor",
    "",
    "NEIGHBOR-BODY",
    "",
  ].join("\r\n");
  writeMemory(root, before);
  const intent = await buildEntryStaleIntent(localHost(), scope(root), {
    entryId: "project_memory:1",
    reason: "crlf reviewed",
  });
  await applyEntryStale(localHost(), scope(root), {
    entryId: "project_memory:1",
    reason: "crlf reviewed",
    confirm: true,
    baselineHash: intent.baselineHash,
    intentHash: intent.intentHash,
  });
  assert.equal(
    readMemory(root),
    before.replace(
      "- applies-to: crlf\r\n",
      "- applies-to: crlf\r\n- status: stale\r\n- stale-reason: crlf reviewed\r\n",
    ),
  );
});

test("entry stale apply requires confirmation and rejects a changed baseline", async (t) => {
  const root = tempRoot(t, "confirm");
  writeMemory(root, BEFORE);
  const intent = await buildEntryStaleIntent(localHost(), scope(root), {
    entryId: "project_memory:1",
    reason: "reviewed",
  });

  const unconfirmed = await applyEntryStale(
    localHost(),
    scope(root),
    {
      entryId: "project_memory:1",
      reason: "reviewed",
      confirm: false,
      baselineHash: intent.baselineHash,
      intentHash: intent.intentHash,
    },
  ).catch((cause: unknown) => cause);
  assert.ok(unconfirmed instanceof MemoryEntryEditError);
  assert.equal(unconfirmed.code, "confirmation_required");
  assert.equal(readMemory(root), BEFORE);

  const changed = BEFORE.replace("BODY-BETA-LINE-1", "BODY-BETA-LINE-1-EXTERNAL");
  writeMemory(root, changed);
  const staleBaseline = await applyEntryStale(
    localHost(),
    scope(root),
    {
      entryId: "project_memory:1",
      reason: "reviewed",
      confirm: true,
      baselineHash: intent.baselineHash,
      intentHash: intent.intentHash,
    },
  ).catch((cause: unknown) => cause);
  assert.ok(staleBaseline instanceof MemoryEntryEditError);
  assert.equal(staleBaseline.code, "baseline_mismatch");
  assert.equal(staleBaseline.currentHash, memoryContentHash(changed));
  assert.equal(readMemory(root), changed);
});

test("an already stale entry is idempotent and can revise only its reason", async (t) => {
  const root = tempRoot(t, "idempotent");
  const stale = BEFORE.replace(
    "- applies-to: alpha\n",
    [
      "- applies-to: alpha",
      "- status: stale",
      "- stale-reason: original reason",
      "",
    ].join("\n"),
  );
  writeMemory(root, stale);

  const intent = await buildEntryStaleIntent(localHost(), scope(root), {
    entryId: "project_memory:1",
    reason: "original reason",
  });
  assert.equal(intent.entry.status, "stale");
  assert.equal(intent.patch.changed, false);
  assert.deepEqual(intent.patch.changes, []);
  assert.equal(intent.diff.changed, false);

  const noop = await applyEntryStale(
    localHost(),
    scope(root),
    {
      entryId: "project_memory:1",
      reason: "original reason",
      confirm: true,
      baselineHash: intent.baselineHash,
      intentHash: intent.intentHash,
    },
  );
  assert.equal(noop.applied, false);
  assert.equal(noop.unchanged, true);
  assert.equal(noop.reason, "entry_already_stale");
  assert.equal(noop.audit.replacedAt, null);
  assert.equal(readMemory(root), stale);

  const revised = await buildEntryStaleIntent(localHost(), scope(root), {
    entryId: "project_memory:1",
    reason: "revised reason",
  });
  assert.equal(revised.patch.changed, true);
  assert.deepEqual(
    revised.patch.changes.map((change) => [change.kind, change.after]),
    [["replaced", "- stale-reason: revised reason"]],
  );
  const receipt = await applyEntryStale(
    localHost(),
    scope(root),
    {
      entryId: "project_memory:1",
      reason: "revised reason",
      confirm: true,
      baselineHash: revised.baselineHash,
      intentHash: revised.intentHash,
    },
  );
  assert.equal(receipt.applied, true);
  assert.equal(
    readMemory(root),
    stale.replace("- stale-reason: original reason", "- stale-reason: revised reason"),
  );
});

test("malformed, ambiguous and mismatched entries are refused", async (t) => {
  const root = tempRoot(t, "invalid");
  const malformed = [
    "## Missing applies-to",
    "- source: docs/progress.md",
    "- date: 2026-12-01",
    "",
    "body",
  ].join("\n");
  writeMemory(root, malformed);
  const malformedError = await buildEntryStaleIntent(localHost(), scope(root), {
    entryId: "project_memory:1",
  }).catch((cause: unknown) => cause);
  assert.ok(malformedError instanceof MemoryEntryEditError);
  assert.equal(malformedError.code, "entry_malformed");
  assert.equal(readMemory(root), malformed);

  const ambiguous = [
    "## Duplicate status",
    "- source: docs/progress.md",
    "- date: 2026-12-01",
    "- applies-to: alpha",
    "- status: active",
    "- status: stale",
    "",
    "body",
  ].join("\n");
  writeMemory(root, ambiguous);
  const ambiguousError = await buildEntryStaleIntent(localHost(), scope(root), {
    entryId: "project_memory:1",
  }).catch((cause: unknown) => cause);
  assert.ok(ambiguousError instanceof MemoryEntryEditError);
  assert.equal(ambiguousError.code, "entry_ambiguous");
  assert.equal(readMemory(root), ambiguous);

  writeMemory(root, BEFORE);
  const missing = await buildEntryStaleIntent(localHost(), scope(root), {
    entryId: "project_memory:99",
  }).catch((cause: unknown) => cause);
  assert.ok(missing instanceof MemoryEntryEditError);
  assert.equal(missing.code, "entry_not_found");
  assert.equal(missing.status, 404);

  const invalid = await buildEntryStaleIntent(localHost(), scope(root), {
    entryId: "../../PROJECT_MEMORY.md",
  }).catch((cause: unknown) => cause);
  assert.ok(invalid instanceof MemoryEntryEditError);
  assert.equal(invalid.code, "invalid_entry_id");
  assert.equal(invalid.status, 400);

  const moved = await buildEntryStaleIntent(localHost(), scope(root), {
    entryId: "project_memory:2",
    line: 1,
  }).catch((cause: unknown) => cause);
  assert.ok(moved instanceof MemoryEntryEditError);
  assert.equal(moved.code, "entry_anchor_mismatch");
  assert.equal(moved.status, 409);
  assert.equal(readMemory(root), BEFORE);
});

test("entry stale intent rejects symlinked documents and workspace escapes", async (t) => {
  if (process.platform === "win32") return;
  const root = tempRoot(t, "symlink");
  const outside = tempRoot(t, "outside");
  const outsideFile = writeMemory(outside, BEFORE);
  fs.symlinkSync(outsideFile, path.join(root, "PROJECT_MEMORY.md"));

  const linked = await buildEntryStaleIntent(localHost(), scope(root), {
    entryId: "project_memory:1",
  }).catch((cause: unknown) => cause);
  assert.ok(linked instanceof MemoryEntryEditError);
  assert.equal(linked.code, "document_symlink");
  assert.equal(linked.status, 409);
  assert.equal(fs.readFileSync(outsideFile, "utf8"), BEFORE);

  fs.unlinkSync(path.join(root, "PROJECT_MEMORY.md"));
  const outsideRoot = tempRoot(t, "outside-root");
  writeMemory(outsideRoot, BEFORE);
  const rootLink = path.join(os.tmpdir(), `memory-entry-stale-link-${crypto.randomUUID()}`);
  fs.symlinkSync(outsideRoot, rootLink);
  t.after(() => fs.rmSync(rootLink, { force: true }));
  const escaped = await buildEntryStaleIntent(localHost(), scope(rootLink), {
    entryId: "project_memory:1",
  }).catch((cause: unknown) => cause);
  assert.ok(escaped instanceof MemoryEntryEditError);
  assert.equal(escaped.code, "document_escaped");
  assert.equal(escaped.status, 403);
  assert.equal(readMemory(outsideRoot), BEFORE);
});

test("API refuses a foreign user and never writes before confirmation", async (t) => {
  const root = tempRoot(t, "api");
  writeMemory(root, BEFORE);

  const db = await import("../src/db.js");
  const auth = await import("../src/auth.js");
  const { memoryRouter } = await import("../src/routes/memory.js");
  db.createUser({
    id: "user-a",
    username: "user-a",
    passwordHash: auth.hashPassword("fixture-password"),
    role: "member",
  });
  db.createUser({
    id: "user-b",
    username: "user-b",
    passwordHash: auth.hashPassword("fixture-password"),
    role: "member",
  });
  db.insertHost("user-a", "host-a", {
    name: "memory entry fixture",
    kind: "local",
    enabled: true,
  });
  db.insertWorkspace({
    id: "workspace-a",
    userId: "user-a",
    projectId: null,
    hostId: "host-a",
    cwd: root,
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });
  db.savePathMapping({
    userId: "user-a",
    hostId: "host-a",
    workspaceId: "workspace-a",
    localRoot: root,
    hostRoot: root,
    state: "verified",
    platform: process.platform === "win32" ? "win32" : "posix",
    caseSensitivity: process.platform === "win32" ? "insensitive" : "sensitive",
    homePath: null,
    verifiedAt: Date.now(),
    errorCode: null,
    error: null,
  });

  const app = express();
  app.use(express.json());
  app.use((req: express.Request & { cookies: Record<string, string> }, _res, next) => {
    const cookies: Record<string, string> = {};
    for (const part of String(req.headers.cookie ?? "").split(";")) {
      const separator = part.indexOf("=");
      if (separator < 0) continue;
      cookies[part.slice(0, separator).trim()] = part.slice(separator + 1).trim();
    }
    req.cookies = cookies;
    next();
  });
  app.use("/api", memoryRouter);
  const server = createServer(app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const call = async (
    userId: string,
    pathname: string,
    body?: Record<string, unknown>,
  ) => {
    const response = await fetch(`${base}${pathname}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        cookie: `ch_session=${auth.createSessionToken(userId)}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return {
      status: response.status,
      body: text ? JSON.parse(text) : null,
    };
  };

  const foreign = await call(
    "user-b",
    "/api/workspaces/workspace-a/memory/entries/project_memory:1/stale-intent",
    {},
  );
  assert.equal(foreign.status, 404);

  const intentResponse = await call(
    "user-a",
    "/api/workspaces/workspace-a/memory/entries/project_memory:1/stale-intent",
    { reason: "api reviewed" },
  );
  assert.equal(intentResponse.status, 409);
  assert.equal(intentResponse.body?.code, "memory_write_blocked");
  const intent = intentResponse.body?.intent as {
    baselineHash: string;
    intentHash: string;
    apply: string;
    targetEntryId: string;
  };
  assert.equal(intent.apply, "blocked");
  assert.equal(intent.targetEntryId, "project_memory:1");
  assert.equal(readMemory(root), BEFORE);

  const encoded = await call(
    "user-a",
    "/api/workspaces/workspace-a/memory/entries/project_memory%3A1/stale-intent",
    { reason: "encoded review" },
  );
  assert.equal(encoded.status, 409);
  assert.equal(encoded.body?.intent?.targetEntryId, "project_memory:1");
  assert.equal(readMemory(root), BEFORE);

  const unconfirmed = await call(
    "user-a",
    "/api/workspaces/workspace-a/memory/entries/project_memory:1/stale-apply",
    {
      confirm: false,
      baselineHash: intent.baselineHash,
      intentHash: intent.intentHash,
      reason: "api reviewed",
    },
  );
  assert.equal(unconfirmed.status, 400);
  assert.equal(unconfirmed.body?.code, "confirmation_required");
  assert.equal(readMemory(root), BEFORE);

  const applied = await call(
    "user-a",
    "/api/workspaces/workspace-a/memory/entries/project_memory:1/stale-apply",
    {
      confirm: true,
      baselineHash: intent.baselineHash,
      intentHash: intent.intentHash,
      reason: "api reviewed",
    },
  );
  assert.equal(applied.status, 200);
  assert.equal(applied.body?.applied, true);
  assert.equal(applied.body?.entry?.status, "stale");
  assert.equal(
    readMemory(root),
    BEFORE.replace(
      "- applies-to: alpha\n",
      "- applies-to: alpha\n- status: stale\n- stale-reason: api reviewed\n",
    ),
  );
});
