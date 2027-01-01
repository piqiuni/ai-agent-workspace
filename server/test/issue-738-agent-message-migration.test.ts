import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { ensureAgentMessageSchema } from "../src/db/agentMessageSchema.js";

test("#738 migrates global event_id uniqueness to user-scoped identity", () => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(`
      PRAGMA foreign_keys = OFF;
      CREATE TABLE agent_messages (
        user_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        request_digest TEXT NOT NULL,
        host_id TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        provider_instance_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        native_id TEXT NOT NULL DEFAULT '',
        cwd TEXT,
        agent_generation TEXT NOT NULL,
        mode TEXT NOT NULL,
        receipt_state TEXT NOT NULL,
        settlement_state TEXT,
        connection_epoch TEXT,
        baseline_turn_id TEXT,
        turn_id TEXT,
        accepted_at INTEGER NOT NULL,
        queued_at INTEGER,
        dispatched_at INTEGER,
        delivered_at INTEGER,
        steered_at INTEGER,
        interrupted_at INTEGER,
        outcome_unknown_at INTEGER,
        settled_at INTEGER,
        final_activity_json TEXT,
        final_activity_truncated INTEGER NOT NULL DEFAULT 0,
        error_code TEXT,
        error_message TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, message_id)
      );
      CREATE TABLE agent_message_events (
        user_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        event_id TEXT NOT NULL UNIQUE,
        host_id TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        provider_instance_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        turn_id TEXT,
        agent_generation TEXT NOT NULL,
        connection_epoch TEXT,
        type TEXT NOT NULL,
        receipt_state TEXT NOT NULL,
        settlement_state TEXT,
        observed_at_client_ms INTEGER NOT NULL,
        final_activity_json TEXT,
        data_json TEXT NOT NULL DEFAULT '{}',
        PRIMARY KEY (user_id, message_id, sequence)
      );
    `);
    for (const [user, message] of [["user-a", "message-a"], ["user-b", "message-b"]]) {
      database.prepare(`
        INSERT INTO agent_messages (
          user_id, message_id, request_digest, host_id, provider_id,
          provider_instance_id, session_id, agent_generation, mode,
          receipt_state, accepted_at, created_at, updated_at
        ) VALUES (?, ?, 'digest', 'host', 'codex', 'default', 'session', 'generation',
          'queue', 'accepted', 1, 1, 1)
      `).run(user, message);
      database.prepare(`
        INSERT INTO agent_message_events (
          user_id, message_id, sequence, event_id, host_id, provider_id,
          provider_instance_id, session_id, agent_generation, type,
          receipt_state, observed_at_client_ms
        ) VALUES (?, ?, 1, ?, 'host', 'codex', 'default', 'session',
          'generation', 'message.accepted', 'accepted', 1)
      `).run(user, message, `${message}:1`);
    }

    ensureAgentMessageSchema(database);

    const messageColumns = database.prepare(
      "PRAGMA table_info(agent_messages)",
    ).all() as Array<{ name?: unknown }>;
    assert.ok(messageColumns.some((column) => column.name === "client_user_message_id"));
    assert.deepEqual(
      database.prepare(
        "SELECT client_user_message_id FROM agent_messages ORDER BY user_id",
      ).all().map((row) => row.client_user_message_id),
      ["message-a", "message-b"],
    );

    const sharedEventId = "agent-message:v1:shared:1";
    const insert = database.prepare(`
      INSERT INTO agent_message_events (
        user_id, message_id, sequence, event_id, host_id, provider_id,
        provider_instance_id, session_id, agent_generation, type,
        receipt_state, observed_at_client_ms
      ) VALUES (?, ?, 2, ?, 'host', 'codex', 'default', 'session',
        'generation', 'activity.final', 'delivered', 2)
    `);
    insert.run("user-a", "message-a", sharedEventId);
    insert.run("user-b", "message-b", sharedEventId);

    database.prepare(`
      INSERT INTO agent_messages (
        user_id, message_id, request_digest, host_id, provider_id,
        provider_instance_id, session_id, client_user_message_id,
        agent_generation, mode, receipt_state, accepted_at, created_at, updated_at
      ) VALUES ('user-a', 'message-a2', 'digest', 'host', 'codex', 'default',
        'session-b', 'message-a2', 'generation', 'queue', 'accepted', 1, 1, 1)
    `).run();
    assert.throws(
      () => insert.run("user-a", "message-a2", sharedEventId),
      /UNIQUE constraint failed/,
    );
  } finally {
    database.close();
  }
});
