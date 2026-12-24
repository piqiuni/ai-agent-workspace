import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import express from "express";
import { listenOnEphemeralPort } from "./ephemeral-port.js";

const USER = "history-user-a";
const OTHER_USER = "history-user-b";

// Routes resolve CODEX_HUB_DATA at import time, so isolate it before importing
// any module that reaches env.js (memoryRead imports the SSH host transport).
const apiDataDir = path.join(os.tmpdir(), `user-memory-history-api-${crypto.randomUUID()}`);
fs.mkdirSync(apiDataDir, { recursive: true });
process.env.CODEX_HUB_DATA = apiDataDir;

const { MISSING_MEMORY_HASH, memoryContentHash } = await import(
  "../src/memoryScope.js"
);
const {
  USER_MEMORY_HISTORY_LIMIT,
  UserMemoryIndexError,
  applyUserMemoryIndex,
  listUserMemoryIndexHistory,
  rollbackUserMemoryIndex,
  userMemoryHistoryDirectory,
  userMemoryIndexPath,
} = await import("../src/userMemoryIndex.js");

after(async () => {
  try {
    const { db } = await import("../src/db.js");
    db.close();
  } catch {
    /* the fixture database may already be closed */
  }
  fs.rmSync(apiDataDir, { recursive: true, force: true });
});

function tempRoot(t: test.TestContext, label: string): string {
  const root = path.join(os.tmpdir(), `user-memory-history-${label}-${crypto.randomUUID()}`);
  fs.mkdirSync(root, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function document(label: string): string {
  return `# MEMORY\n\n<!-- codex-hub:user-memory-index -->\n${label}\n`;
}

function apply(
  dataDir: string,
  userId: string,
  markdown: string,
  baselineHash: string,
): Promise<{ audit: { newHash: string; archivedSnapshotId: string | null; historyCount: number } }> {
  return applyUserMemoryIndex({
    dataDir,
    userId,
    confirm: true,
    baselineHash,
    markdown,
  });
}

function isCode(code: string): (error: unknown) => boolean {
  return (error: unknown) =>
    error instanceof UserMemoryIndexError && error.code === code;
}

test("apply archives the replaced document and keeps ten sorted descriptors", async (t) => {
  const dataDir = tempRoot(t, "bounded");
  const documents = Array.from({ length: USER_MEMORY_HISTORY_LIMIT + 2 }, (_, index) =>
    document(`doc-${index + 1}`),
  );

  let baseline = MISSING_MEMORY_HASH;
  let previousReceipt: { audit: { newHash: string; archivedSnapshotId: string | null; historyCount: number } } | null =
    null;
  for (const markdown of documents) {
    const receipt = await apply(dataDir, USER, markdown, baseline);
    baseline = receipt.audit.newHash;
    previousReceipt = receipt;
  }

  // The first apply had nothing to archive; every later one archived its
  // predecessor, and pruning left the newest ten.
  assert.ok(previousReceipt);
  assert.equal(previousReceipt.audit.historyCount, USER_MEMORY_HISTORY_LIMIT);
  assert.ok(previousReceipt.audit.archivedSnapshotId);

  const history = listUserMemoryIndexHistory(dataDir, USER);
  assert.equal(history.version, "user-memory-index-history-v1");
  assert.equal(history.readOnly, true);
  assert.equal(history.writeAuthority, "none");
  assert.equal(history.automaticWrite, false);
  assert.equal(history.limit, USER_MEMORY_HISTORY_LIMIT);
  assert.equal(history.snapshots.length, USER_MEMORY_HISTORY_LIMIT);
  assert.deepEqual(
    history.snapshots.map((snapshot) => snapshot.hash),
    documents.slice(1, USER_MEMORY_HISTORY_LIMIT + 1).reverse().map(memoryContentHash),
  );
  for (let index = 1; index < history.snapshots.length; index += 1) {
    assert.ok(
      history.snapshots[index - 1]!.replacedAt > history.snapshots[index]!.replacedAt,
      `expected strictly descending replacedAt at index ${index}`,
    );
  }
  for (const snapshot of history.snapshots) {
    assert.deepEqual(
      Object.keys(snapshot).sort(),
      ["bytes", "current", "hash", "id", "replacedAt"],
    );
    assert.match(snapshot.id, /^v1-[a-f0-9]{16}-\d{13}\.md$/);
    const original = documents.find(
      (entry) => memoryContentHash(entry) === snapshot.hash,
    );
    assert.ok(original);
    assert.equal(snapshot.bytes, Buffer.byteLength(original, "utf8"));
    assert.equal(snapshot.current, false);
  }

  const historyDir = userMemoryHistoryDirectory(dataDir, USER);
  const names = fs.readdirSync(historyDir).sort();
  assert.equal(names.length, USER_MEMORY_HISTORY_LIMIT);
  assert.ok(names.every((name) => name.endsWith(".md") && !name.endsWith(".tmp")));
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(historyDir).mode & 0o777, 0o700);
    for (const name of names) {
      assert.equal(fs.statSync(path.join(historyDir, name)).mode & 0o777, 0o600);
    }
  }
});

test("rollback restores exact bytes and archives the current document", async (t) => {
  const dataDir = tempRoot(t, "rollback");
  const first = "# MEMORY\r\n\r\n<!-- codex-hub:user-memory-index -->\r\nfirst body  \r\n";
  const second = document("second body");
  const firstReceipt = await apply(dataDir, USER, first, MISSING_MEMORY_HASH);
  const secondReceipt = await apply(dataDir, USER, second, firstReceipt.audit.newHash);
  assert.ok(secondReceipt.audit.archivedSnapshotId);

  const before = listUserMemoryIndexHistory(dataDir, USER);
  const snapshot = before.snapshots.find(
    (entry) => entry.hash === memoryContentHash(first),
  );
  assert.ok(snapshot);
  assert.equal(snapshot.current, false);

  const receipt = await rollbackUserMemoryIndex({
    dataDir,
    userId: USER,
    confirm: true,
    snapshotId: snapshot.id,
    baselineHash: secondReceipt.audit.newHash,
  });
  assert.equal(receipt.version, "user-memory-index-rollback-v1");
  assert.equal(receipt.applied, true);
  assert.equal(receipt.confirmation, "explicit_user_confirmation");
  assert.equal(receipt.writeAuthority, "confirmed_user");
  assert.equal(receipt.automaticWrite, false);
  assert.equal(receipt.audit.snapshotId, snapshot.id);
  assert.equal(receipt.audit.beforeHash, secondReceipt.audit.newHash);
  assert.equal(receipt.audit.restoredHash, memoryContentHash(first));
  assert.equal(receipt.audit.restoredBytes, Buffer.byteLength(first, "utf8"));
  assert.ok(receipt.audit.archivedSnapshotId);

  assert.deepEqual(
    fs.readFileSync(userMemoryIndexPath(dataDir, USER)),
    Buffer.from(first, "utf8"),
  );

  const restored = listUserMemoryIndexHistory(dataDir, USER);
  const archivedCurrent = restored.snapshots.find(
    (entry) => entry.id === receipt.audit.archivedSnapshotId,
  );
  assert.ok(archivedCurrent);
  assert.equal(archivedCurrent.hash, secondReceipt.audit.newHash);
  assert.equal(archivedCurrent.bytes, Buffer.byteLength(second, "utf8"));
  assert.equal(archivedCurrent.current, false);
  assert.equal(
    restored.snapshots.find((entry) => entry.hash === memoryContentHash(first))?.current,
    true,
  );
});

test("rollback rejects stale baselines, foreign ids, unknown ids and symlinks", async (t) => {
  const dataDir = tempRoot(t, "reject");
  const first = document("reject-first");
  const second = document("reject-second");
  const firstReceipt = await apply(dataDir, USER, first, MISSING_MEMORY_HASH);
  const secondReceipt = await apply(dataDir, USER, second, firstReceipt.audit.newHash);
  const before = listUserMemoryIndexHistory(dataDir, USER);
  const snapshot = before.snapshots.find(
    (entry) => entry.hash === memoryContentHash(first),
  );
  assert.ok(snapshot);

  await assert.rejects(
    rollbackUserMemoryIndex({
      dataDir,
      userId: USER,
      confirm: true,
      snapshotId: snapshot.id,
      baselineHash: firstReceipt.audit.newHash,
    }),
    (error: unknown) =>
      error instanceof UserMemoryIndexError &&
      error.code === "baseline_mismatch" &&
      error.status === 409 &&
      error.currentHash === secondReceipt.audit.newHash,
  );

  await assert.rejects(
    rollbackUserMemoryIndex({
      dataDir,
      userId: USER,
      confirm: true,
      snapshotId: "v1-0000000000000000-9999999999999.md",
      baselineHash: secondReceipt.audit.newHash,
    }),
    isCode("unknown_snapshot"),
  );
  await assert.rejects(
    rollbackUserMemoryIndex({
      dataDir,
      userId: USER,
      confirm: true,
      snapshotId: "../MEMORY.md",
      baselineHash: secondReceipt.audit.newHash,
    }),
    isCode("invalid_snapshot"),
  );
  await assert.rejects(
    rollbackUserMemoryIndex({
      dataDir,
      userId: USER,
      confirm: false,
      snapshotId: snapshot.id,
      baselineHash: secondReceipt.audit.newHash,
    }),
    isCode("confirm_required"),
  );

  // A valid snapshot id from another user's scope never resolves here.
  const foreignFirst = document("foreign-first");
  const foreignSecond = document("foreign-second");
  const foreignFirstReceipt = await apply(
    dataDir,
    OTHER_USER,
    foreignFirst,
    MISSING_MEMORY_HASH,
  );
  await apply(dataDir, OTHER_USER, foreignSecond, foreignFirstReceipt.audit.newHash);
  const foreign = listUserMemoryIndexHistory(dataDir, OTHER_USER);
  const foreignSnapshot = foreign.snapshots.find(
    (entry) => entry.hash === memoryContentHash(foreignFirst),
  );
  assert.ok(foreignSnapshot);
  assert.equal(
    before.snapshots.some((entry) => entry.id === foreignSnapshot.id),
    false,
  );
  await assert.rejects(
    rollbackUserMemoryIndex({
      dataDir,
      userId: USER,
      confirm: true,
      snapshotId: foreignSnapshot.id,
      baselineHash: secondReceipt.audit.newHash,
    }),
    isCode("unknown_snapshot"),
  );
  assert.equal(
    fs.readFileSync(userMemoryIndexPath(dataDir, OTHER_USER), "utf8"),
    foreignSecond,
  );

  // Replace a real snapshot with a symlink. The id stays valid, but reading
  // outside the user's history is refused.
  const historyDir = userMemoryHistoryDirectory(dataDir, USER);
  const snapshotPath = path.join(historyDir, snapshot.id);
  fs.unlinkSync(snapshotPath);
  const outside = tempRoot(t, "outside");
  fs.writeFileSync(path.join(outside, "snapshot.md"), first);
  try {
    fs.symlinkSync(path.join(outside, "snapshot.md"), snapshotPath, "file");
  } catch {
    fs.symlinkSync(outside, snapshotPath, "junction");
  }
  await assert.rejects(
    rollbackUserMemoryIndex({
      dataDir,
      userId: USER,
      confirm: true,
      snapshotId: snapshot.id,
      baselineHash: secondReceipt.audit.newHash,
    }),
    isCode("snapshot_symlink"),
  );
  assert.equal(fs.readFileSync(path.join(outside, "snapshot.md"), "utf8"), first);
});

test("a symlinked history directory is refused for reads and writes", async (t) => {
  const dataDir = tempRoot(t, "history-link-data");
  const outside = tempRoot(t, "history-link-outside");
  const first = document("history-link-first");
  const receipt = await apply(dataDir, USER, first, MISSING_MEMORY_HASH);
  const scopeDir = path.dirname(userMemoryIndexPath(dataDir, USER));
  const historyDir = path.join(scopeDir, "history");
  fs.writeFileSync(path.join(outside, "snapshot.md"), first);
  fs.symlinkSync(
    outside,
    historyDir,
    process.platform === "win32" ? "junction" : "dir",
  );
  t.after(() => {
    try {
      fs.unlinkSync(historyDir);
    } catch {
      /* temp cleanup also removes the junction */
    }
  });

  await assert.rejects(
    async () => listUserMemoryIndexHistory(dataDir, USER),
    isCode("path_unsafe"),
  );
  await assert.rejects(
    rollbackUserMemoryIndex({
      dataDir,
      userId: USER,
      confirm: true,
      snapshotId: "v1-0000000000000000-9999999999999.md",
      baselineHash: receipt.audit.newHash,
    }),
    isCode("path_unsafe"),
  );
  assert.equal(fs.readFileSync(path.join(outside, "snapshot.md"), "utf8"), first);
});

test("history descriptors are read-only and isolated per user", async (t) => {
  const dataDir = tempRoot(t, "isolated");
  const empty = listUserMemoryIndexHistory(dataDir, USER);
  assert.equal(empty.snapshots.length, 0);
  assert.equal(empty.current.state, "missing");
  assert.equal(fs.existsSync(path.join(dataDir, "memory")), false);

  const alpha = document("alpha-body");
  const beta = document("beta-body");
  const alphaFirst = await apply(dataDir, USER, alpha, MISSING_MEMORY_HASH);
  await apply(dataDir, USER, document("alpha-next"), alphaFirst.audit.newHash);
  const betaFirst = await apply(dataDir, OTHER_USER, beta, MISSING_MEMORY_HASH);
  await apply(dataDir, OTHER_USER, document("beta-next"), betaFirst.audit.newHash);

  const historyDir = userMemoryHistoryDirectory(dataDir, USER);
  const entriesBefore = fs.readdirSync(historyDir).sort();
  const alphaHistory = listUserMemoryIndexHistory(dataDir, USER);
  const betaHistory = listUserMemoryIndexHistory(dataDir, OTHER_USER);
  const entriesAfter = fs.readdirSync(historyDir).sort();

  assert.deepEqual(entriesAfter, entriesBefore);
  assert.deepEqual(
    alphaHistory.snapshots.map((entry) => entry.hash),
    [memoryContentHash(alpha)],
  );
  assert.deepEqual(
    betaHistory.snapshots.map((entry) => entry.hash),
    [memoryContentHash(beta)],
  );
  assert.equal(
    alphaHistory.snapshots.some((entry) =>
      betaHistory.snapshots.some((other) => other.id === entry.id),
    ),
    false,
  );
  assert.equal(alphaHistory.current.hash, memoryContentHash(document("alpha-next")));
  assert.equal(betaHistory.current.hash, memoryContentHash(document("beta-next")));

  const serialized = JSON.stringify([alphaHistory, betaHistory]);
  assert.ok(!serialized.includes(path.resolve(dataDir)));
  assert.ok(!serialized.includes("alpha-body"));
  assert.ok(!serialized.includes("beta-body"));
  assert.ok(!serialized.includes("markdown"));
  assert.ok(!serialized.includes("relativePath"));
  for (const snapshot of alphaHistory.snapshots) {
    assert.deepEqual(
      Object.keys(snapshot).sort(),
      ["bytes", "current", "hash", "id", "replacedAt"],
    );
  }
  assert.deepEqual(alphaHistory.boundaries, {
    userOnly: true,
    bodiesExposed: false,
    absolutePathsExposed: false,
    arbitraryDirectoryTraversal: false,
  });
});

test("API lists descriptors and requires confirm plus baseline for rollback", async (t) => {
  const db = await import("../src/db.js");
  const auth = await import("../src/auth.js");
  const { memoryRouter } = await import("../src/routes/memory.js");
  const userId = "history-api-user";
  const otherId = "history-api-other";
  db.createUser({
    id: userId,
    username: userId,
    passwordHash: auth.hashPassword("fixture-password"),
    role: "member",
  });
  db.createUser({
    id: otherId,
    username: otherId,
    passwordHash: auth.hashPassword("fixture-password"),
    role: "member",
  });

  const first = document("api-first");
  const second = document("api-second");
  const firstReceipt = await apply(apiDataDir, userId, first, MISSING_MEMORY_HASH);
  const secondReceipt = await apply(apiDataDir, userId, second, firstReceipt.audit.newHash);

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
  const { url: base } = await listenOnEphemeralPort(() => server);
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const call = async (
    pathname: string,
    body?: Record<string, unknown>,
  ): Promise<{ status: number; body: Record<string, unknown> }> => {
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
      body: text ? JSON.parse(text) : {},
    };
  };

  const listed = await call("/api/memory/user-index/history");
  assert.equal(listed.status, 200);
  assert.equal(listed.body.readOnly, true);
  assert.equal(listed.body.writeAuthority, "none");
  assert.equal((listed.body.snapshots as Array<Record<string, unknown>>).length, 1);
  assert.equal(JSON.stringify(listed.body).includes("api-first"), false);
  assert.equal(JSON.stringify(listed.body).includes(path.resolve(apiDataDir)), false);

  const snapshot = (listed.body.snapshots as Array<{ id: string; hash: string }>)[0]!;
  assert.equal(snapshot.hash, memoryContentHash(first));

  const noConfirm = await call("/api/memory/user-index/rollback", {
    snapshotId: snapshot.id,
    baselineHash: secondReceipt.audit.newHash,
  });
  assert.equal(noConfirm.status, 400);
  assert.equal(noConfirm.body.code, "confirmation_required");

  const noBaseline = await call("/api/memory/user-index/rollback", {
    confirm: true,
    snapshotId: snapshot.id,
  });
  assert.equal(noBaseline.status, 400);
  assert.equal(noBaseline.body.code, "validation_failed");

  const rolledBack = await call("/api/memory/user-index/rollback", {
    confirm: true,
    snapshotId: snapshot.id,
    baselineHash: secondReceipt.audit.newHash,
  });
  assert.equal(rolledBack.status, 200);
  const audit = rolledBack.body.audit as { beforeHash: string; restoredHash: string };
  assert.equal(audit.beforeHash, secondReceipt.audit.newHash);
  assert.equal(audit.restoredHash, memoryContentHash(first));
  assert.equal(fs.readFileSync(userMemoryIndexPath(apiDataDir, userId), "utf8"), first);

  const stale = await call("/api/memory/user-index/rollback", {
    confirm: true,
    snapshotId: snapshot.id,
    baselineHash: secondReceipt.audit.newHash,
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, "baseline_mismatch");
});

test("rapid same-millisecond applies and rollbacks preserve strictly monotonic newest-first order", async (t) => {
  const dataDir = tempRoot(t, "same-ms-monotonic");
  const fixedNow = 1_760_000_000_000;
  t.mock.method(Date, "now", () => fixedNow);

  const documents = Array.from({ length: USER_MEMORY_HISTORY_LIMIT + 4 }, (_, index) =>
    document(`burst-${String(index + 1).padStart(2, "0")}`),
  );
  let baseline = MISSING_MEMORY_HASH;
  let lastNewHash = MISSING_MEMORY_HASH;
  for (const markdown of documents) {
    const receipt = await apply(dataDir, USER, markdown, baseline);
    baseline = receipt.audit.newHash;
    lastNewHash = receipt.audit.newHash;
  }

  const afterBurst = listUserMemoryIndexHistory(dataDir, USER);
  assert.equal(afterBurst.snapshots.length, USER_MEMORY_HISTORY_LIMIT);
  assert.deepEqual(
    afterBurst.snapshots.map((snapshot) => snapshot.hash),
    documents
      .slice(documents.length - 1 - USER_MEMORY_HISTORY_LIMIT, documents.length - 1)
      .reverse()
      .map(memoryContentHash),
  );
  for (let index = 1; index < afterBurst.snapshots.length; index += 1) {
    assert.ok(afterBurst.snapshots[index - 1]!.replacedAt > afterBurst.snapshots[index]!.replacedAt);
  }

  // Rolling back in the exact same millisecond must also archive strictly newer.
  const target = afterBurst.snapshots[afterBurst.snapshots.length - 1]!;
  const maxBeforeRollback = afterBurst.snapshots[0]!.replacedAt;
  const rollback = await rollbackUserMemoryIndex({
    dataDir,
    userId: USER,
    confirm: true,
    snapshotId: target.id,
    baselineHash: lastNewHash,
  });
  const afterRollback = listUserMemoryIndexHistory(dataDir, USER);
  assert.equal(afterRollback.snapshots[0]!.id, rollback.audit.archivedSnapshotId);
  assert.equal(afterRollback.snapshots[0]!.hash, lastNewHash);
  assert.ok(afterRollback.snapshots[0]!.replacedAt > maxBeforeRollback);
});
