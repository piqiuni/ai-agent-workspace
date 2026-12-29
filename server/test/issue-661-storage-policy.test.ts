import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-661-storage-policy-"));
const dataDir = path.join(tmpRoot, "data");
const homeDir = path.join(tmpRoot, "home");
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(homeDir, { recursive: true });
process.env.CODEX_HUB_DATA = dataDir;

const {
  executeStoragePolicy,
  isStrictlyProtectedStorageFile,
  parseStorageRetentionPolicy,
  previewStoragePolicy,
} = await import("../src/storagePolicy.js");
const { DEFAULT_SOVREL_GITHUB_CLIENT_ID } = await import("../src/db/githubAuthSchema.js");

const fakeHost = {
  id: "host-local",
  userId: "u-1",
  config: { name: "local", kind: "local" as const },
  createdAt: 1,
  updatedAt: 1,
};

test.after(() => {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    /* ignore cleanup timing */
  }
});

test("Issue 661: default GitHub OAuth Device Flow Client ID is built in", () => {
  assert.equal(DEFAULT_SOVREL_GITHUB_CLIENT_ID, "Ov23liywLIwBKWkAcW2y");
});

test("Issue 661: parseStorageRetentionPolicy validates supported actions and protects credentials", () => {
  assert.deepEqual(
    parseStorageRetentionPolicy({
      agent: "codex",
      retainDays: 30,
      maxHistory: 5,
      action: "delete-archived",
    }),
    { agent: "codex", retainDays: 30, maxHistory: 5, action: "delete-archived" },
  );
  assert.deepEqual(
    parseStorageRetentionPolicy({
      agent: "agy",
      retainDays: 7,
      maxHistory: 0,
      action: "delete-brain-artifacts",
    }),
    { agent: "agy", retainDays: 7, maxHistory: 0, action: "delete-brain-artifacts" },
  );
  assert.throws(
    () =>
      parseStorageRetentionPolicy({
        agent: "codex",
        retainDays: 7,
        maxHistory: 0,
        action: "wipe-everything",
      }),
    /Policy action must be/,
  );

  for (const name of [
    "auth.json",
    "credentials.json",
    ".credentials.json",
    ".env",
    "server.pem",
    "private.key",
    "id_rsa",
    "hub.db",
    "state.sqlite-wal",
    "api_token.json",
    "client_secret.txt",
  ]) {
    assert.equal(isStrictlyProtectedStorageFile(name), true, `${name} must be protected`);
  }
  assert.equal(isStrictlyProtectedStorageFile("session-old.jsonl"), false);
  assert.equal(isStrictlyProtectedStorageFile("screenshot.png"), false);
});

test("Issue 661: delete-archived enforces double confirmation and preserves credentials", () => {
  const archiveDir = path.join(dataDir, "storage-archive", fakeHost.id, "codex", "2026-01-01");
  fs.mkdirSync(archiveDir, { recursive: true });
  const now = Date.UTC(2026, 11, 29, 12, 0, 0);
  const oldTime = new Date(now - 60 * 86_400_000);
  const freshTime = new Date(now - 2 * 86_400_000);

  const oldFile = path.join(archiveDir, "old.jsonl");
  const keepFile = path.join(archiveDir, "recent.jsonl");
  const authFile = path.join(archiveDir, "auth.json");
  const keyFile = path.join(archiveDir, "signing.key");
  fs.writeFileSync(oldFile, "old-history-data");
  fs.writeFileSync(keepFile, "recent-history-data");
  fs.writeFileSync(authFile, '{"secret":"keep"}');
  fs.writeFileSync(keyFile, "PRIVATE-KEY");
  fs.utimesSync(oldFile, oldTime, oldTime);
  fs.utimesSync(keepFile, freshTime, freshTime);
  fs.utimesSync(authFile, oldTime, oldTime);
  fs.utimesSync(keyFile, oldTime, oldTime);

  const policy = { agent: "codex" as const, retainDays: 30, maxHistory: 0, action: "delete-archived" as const };
  const preview = previewStoragePolicy(fakeHost, policy, { now, overrides: { homeDir, dataDir } });
  assert.equal(preview.supported, true);
  assert.equal(preview.archiveFiles, 1);
  assert.equal(preview.keepFiles, 1);
  assert.ok(preview.warnings.includes("protected_files_skipped"));

  assert.throws(
    () => executeStoragePolicy(fakeHost, policy, { confirmed: true, now, overrides: { homeDir, dataDir } }),
    /double confirmation/i,
  );

  const result = executeStoragePolicy(fakeHost, policy, {
    confirmed: true,
    doubleConfirmed: true,
    now,
    overrides: { homeDir, dataDir },
  });
  assert.equal(result.deletedFiles, 1);
  assert.equal(result.skippedProtected, 2);
  assert.equal(fs.existsSync(oldFile), false);
  assert.equal(fs.existsSync(keepFile), true);
  assert.equal(fs.existsSync(authFile), true);
  assert.equal(fs.existsSync(keyFile), true);
});

test("Issue 661: delete-brain-artifacts removes only non-critical expired AGY artifacts", () => {
  const brainDir = path.join(homeDir, ".gemini", "antigravity-cli", "brain", "conv-1");
  const scratchDir = path.join(brainDir, "scratch");
  const sysDir = path.join(brainDir, ".system_generated", "logs");
  fs.mkdirSync(scratchDir, { recursive: true });
  fs.mkdirSync(sysDir, { recursive: true });

  const now = Date.UTC(2026, 11, 29, 12, 0, 0);
  const oldTime = new Date(now - 45 * 86_400_000);

  const oldShot = path.join(brainDir, "preview.png");
  const oldScratch = path.join(scratchDir, "temp.txt");
  const mdPlan = path.join(brainDir, "plan.md");
  const transcript = path.join(sysDir, "transcript.jsonl");
  const auth = path.join(brainDir, "auth.json");

  for (const [file, content] of [
    [oldShot, "pngbytes"],
    [oldScratch, "scratchbytes"],
    [mdPlan, "# Keep plan"],
    [transcript, '{"turn":1}'],
    [auth, '{"token":"keep"}'],
  ] as const) {
    fs.writeFileSync(file, content);
    fs.utimesSync(file, oldTime, oldTime);
  }

  const policy = { agent: "agy" as const, retainDays: 14, maxHistory: 0, action: "delete-brain-artifacts" as const };
  const preview = previewStoragePolicy(fakeHost, policy, { now, overrides: { homeDir, dataDir } });
  assert.equal(preview.supported, true);
  assert.equal(preview.archiveFiles, 2);

  const result = executeStoragePolicy(fakeHost, policy, {
    confirmed: true,
    doubleConfirmed: true,
    now,
    overrides: { homeDir, dataDir },
  });
  assert.equal(result.deletedFiles, 2);
  assert.equal(fs.existsSync(oldShot), false);
  assert.equal(fs.existsSync(oldScratch), false);
  assert.equal(fs.existsSync(mdPlan), true);
  assert.equal(fs.existsSync(transcript), true);
  assert.equal(fs.existsSync(auth), true);
});
