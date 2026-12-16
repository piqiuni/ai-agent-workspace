import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { prepareServerDist } from "./dist-fixture.ts";

const distDir = prepareServerDist();
const distModule = (name: string) => pathToFileURL(path.join(distDir, name)).href;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "issue-356-activity-"));
process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "issue-356-session-activity-secret";

test("#356 cached turn activity refreshes the rail timestamp", async () => {
  const { listSessions } = await import(distModule("sessions.js"));
  const { rememberSession } = await import(distModule("sessions/cache.js"));
  const now = Date.now();
  rememberSession("host-356:thread-356", {
    at: now,
    value: {
      session: {
        id: "thread-356",
        title: "Recent thread",
        cwd: "/work",
        nativeProjectId: null,
        projectId: null,
        source: "desktop",
        updatedAt: now - 4 * 3_600_000,
        createdAt: now - 5 * 3_600_000,
        status: "idle",
        model: null,
        reasoningEffort: null,
        preview: null,
        liveOwner: null,
        ownership: "unknown",
        rolloutPath: null,
      },
      turns: [
        {
          id: "turn-356",
          status: "completed",
          startedAt: now - 120_000,
          completedAt: now - 60_000,
          durationMs: 60_000,
          items: [],
          error: null,
        },
      ],
      nextCursor: null,
      warning: null,
    },
  });

  const connection = {
    host: {
      id: "host-356",
      config: { name: "Local 356", kind: "local" },
    },
    async request(method: string) {
      if (method !== "thread/list") throw new Error(`unexpected RPC ${method}`);
      return {
        data: [
          {
            id: "thread-356",
            name: "Recent thread",
            updatedAt: Math.floor((now - 4 * 3_600_000) / 1000),
          },
        ],
        nextCursor: null,
      };
    },
  };

  const result = await listSessions(connection as never, { limit: 10 });
  assert.equal(result.sessions.length, 1);
  assert.equal(result.sessions[0]!.updatedAt, now - 60_000);
});

test("#356 active delegation projection separates running plans from history", async () => {
  const db = await import(distModule("db.js"));
  const {
    delegationActivityByBinding,
    delegationCountsByBinding,
  } = await import(distModule("sessionRelations.js"));
  const userId = "issue-356-user";
  db.createUser({ id: userId, username: "issue-356", passwordHash: "hash", role: "member" });
  const host = db.insertHost(userId, "issue-356-host", {
    name: "Issue 356",
    kind: "local",
  });
  const agent = db.insertAgent(userId, "issue-356-agent", "Issue 356 agent", "hash");
  const workspace = db.insertWorkspace({
    id: "workspace-356",
    userId,
    projectId: null,
    hostId: host.id,
    cwd: "/work",
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });

  const insertPlan = (id: string) => {
    db.db
      .prepare(
        `INSERT INTO delegations (
          id, user_id, source_agent_id, source_host_id, source_session_id,
          target_provider, target_host_id, target_workspace_id,
          target_workspace_root, permission, acceptance_commands,
          acceptance_profiles, depends_on, status, timeout_seconds,
          expires_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        userId,
        agent.id,
        host.id,
        "thread-356",
        "codex",
        host.id,
        workspace.id,
        "/work",
        "readonly",
        "[]",
        "[]",
        "[]",
        "planned",
        60,
        Date.now() + 60_000,
        Date.now(),
        Date.now(),
      );
  };
  insertPlan("delegation-356-a");
  insertPlan("delegation-356-b");
  db.db
    .prepare(
      `INSERT INTO delegation_runs (
        delegation_id, user_id, executor, status, permission,
        operation_token_hash, operation_token_expires_at,
        created_at, updated_at
      ) VALUES (?, ?, 'fixture', 'running', 'readonly', ?, ?, ?, ?)`,
    )
    .run(
      "delegation-356-a",
      userId,
      "hash",
      Date.now() + 60_000,
      Date.now(),
      Date.now(),
    );

  const key = `${host.id}\u0000thread-356`;
  assert.equal(delegationCountsByBinding(userId).get(key), 2);
  assert.deepEqual(delegationActivityByBinding(userId).get(key), {
    count: 2,
    activeCount: 1,
  });
});
