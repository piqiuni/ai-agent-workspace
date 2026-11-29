import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

const tempBase = await realpath(tmpdir());
const temp = await mkdtemp(path.join(tempBase, "workspace-delegation-acceptance-"));

// Simulate a data directory written before acceptance profile metadata existed.
const legacy = new DatabaseSync(path.join(temp, "hub.db"));
legacy.exec(`
CREATE TABLE delegations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  source_agent_id TEXT NOT NULL,
  target_provider TEXT NOT NULL,
  target_host_id TEXT NOT NULL,
  target_workspace_id TEXT NOT NULL,
  target_workspace_root TEXT NOT NULL,
  permission TEXT NOT NULL CHECK (permission IN ('readonly', 'workspace', 'full')),
  acceptance_commands TEXT NOT NULL,
  depends_on TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL CHECK (status IN ('planned', 'canceled', 'expired')),
  timeout_seconds INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  canceled_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
`);
legacy.close();

process.env.CODEX_HUB_DATA = temp;

const { db } = await import("../src/db.js");
const { describeDelegationAcceptanceProfile } = await import("../src/contracts.js");

test.after(async () => {
  db.close();
  const target = await realpath(temp);
  assert.equal(path.dirname(target), tempBase);
  assert.match(path.basename(target), /^workspace-delegation-acceptance-/);
  await rm(target, { recursive: true, force: true });
});

test("legacy delegation tables gain an idempotent acceptance_profiles column", () => {
  const columns = db
    .prepare("PRAGMA table_info(delegations)")
    .all() as Array<{ name: string }>;
  assert.ok(columns.some((column) => column.name === "acceptance_profiles"));
  const insert = db.prepare("SELECT COUNT(*) AS count FROM delegations").get() as { count: number };
  assert.equal(insert.count, 0);
});

test("controlled profile descriptors expose stable versions without execution rights", () => {
  assert.deepEqual(describeDelegationAcceptanceProfile("lint"), {
    id: "lint",
    version: "1",
    status: "recorded",
  });
  assert.deepEqual(describeDelegationAcceptanceProfile("unit"), {
    id: "unit",
    version: "1",
    status: "recorded",
  });
  assert.deepEqual(describeDelegationAcceptanceProfile("shell"), {
    id: "shell",
    version: null,
    status: "unsupported",
  });
});
