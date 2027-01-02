import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

const repo = path.resolve(import.meta.dirname, "..", "..");
const tempBase = await realpath(tmpdir());
const dataDir = await mkdtemp(path.join(tempBase, "workspace-codex-migration-"));

test.after(async () => {
  const target = await realpath(dataDir);
  assert.equal(path.dirname(target), tempBase);
  assert.match(path.basename(target), /^workspace-codex-migration-/);
  await rm(target, { recursive: true, force: true });
});

test("legacy Codex input ownership rows migrate to durable operation states", () => {
  const legacyDb = new DatabaseSync(path.join(dataDir, "hub.db"));
  legacyDb.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'member',
      created_at INTEGER NOT NULL
    );
    CREATE TABLE hosts (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      config TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE codex_input_ownership (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
      thread_id TEXT NOT NULL,
      channel TEXT NOT NULL DEFAULT 'structured' CHECK (channel IN ('structured', 'pty')),
      unresolved_operation TEXT,
      PRIMARY KEY (user_id, host_id, thread_id)
    );
    INSERT INTO users VALUES ('user-a', 'user-a', 'fixture', 'member', 1);
    INSERT INTO hosts VALUES ('host-a', 'user-a', '{}', 1, 1);
    INSERT INTO codex_input_ownership
      (user_id, host_id, thread_id, unresolved_operation)
      VALUES ('user-a', 'host-a', 'thread-a', 'operation-from-old-schema');
  `);
  legacyDb.close();

  const script = `
    const { db } = await import('./server/src/db.ts');
    const { codexInputPermission, codexInputStatus } = await import('./server/src/codexInput.ts');
    const permission = codexInputPermission({ userId: 'user-a', id: 'host-a' }, 'thread-a');
    const status = codexInputStatus({ userId: 'user-a', id: 'host-a' }, 'thread-a');
    const columns = db.prepare('PRAGMA table_info(codex_input_ownership)').all().map((c) => c.name);
    console.log(JSON.stringify({ status, permission, columns }));
    db.close();
  `;
  const output = execFileSync(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", script],
    {
      cwd: repo,
      encoding: "utf8",
      env: { ...process.env, CODEX_HUB_DATA: dataDir },
    },
  );
  const result = JSON.parse(output.trim()) as {
    status: { state: string; operationId?: string };
    permission: string;
    columns: string[];
  };

  assert.deepEqual(result.status, {
    managed: true,
    channel: "structured",
    state: "outcome_unknown",
    operationId: "operation-from-old-schema",
  });
  assert.equal(result.permission, "unknown");
  assert.ok(result.columns.includes("state"));
  assert.ok(result.columns.includes("operation_id"));
  assert.ok(result.columns.includes("owner_epoch"));
  assert.ok(result.columns.includes("permission_mode"));
});
