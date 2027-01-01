import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";

const tempBase = await realpath(tmpdir());
const temp = await mkdtemp(path.join(tempBase, "session-projection-"));
process.env.CODEX_HUB_DATA = temp;
process.env.CODEX_HUB_SECRET = "session-projection-test-secret";

const {
  createUser,
  db,
  insertHost,
} = await import("../src/db.js");
const { createSessionToken } = await import("../src/auth.js");
const {
  SESSION_PROJECTION_EVENT_SCHEMA,
  SESSION_PROJECTION_MAX_ITEMS_PER_TURN,
  SESSION_PROJECTION_MAX_TEXT_BYTES,
  SESSION_PROJECTION_MAX_TURNS,
} = await import("../src/sessionProjection/contracts.js");
import type { SessionProjectionEnvelope } from "../src/sessionProjection/contracts.js";
const {
  OrderedSessionProjector,
} = await import("../src/sessionProjection/projector.js");
const {
  SessionStreamProjectionBridge,
} = await import("../src/sessionProjection/legacyBridge.js");
const {
  clearSessionProjectionRegistryForTests,
  latestSessionProjection,
  recentSessionProjection,
  sessionProjectorFor,
} = await import("../src/sessionProjection/registry.js");
const {
  codexProjectionStreamInput,
} = await import("../src/sessionProjection/codexStreamInput.js");
const {
  sessionProjectionRouter,
} = await import("../src/sessionProjection/router.js");
import type {
  SessionSummary,
  TranscriptItem,
  TranscriptTurn,
} from "../src/sessions.js";

test.after(async () => {
  clearSessionProjectionRegistryForTests();
  db.close();
  const target = await realpath(temp);
  assert.equal(path.dirname(target), tempBase);
  assert.match(path.basename(target), /^session-projection-/);
  await rm(target, { recursive: true, force: true });
});

function textItem(id: string, type: "userMessage" | "agentMessage", text: string): TranscriptItem {
  return { id, type, text, media: [], raw: null };
}

function toolItem(id: string, phase: "started" | "completed"): TranscriptItem {
  return {
    id,
    type: "commandExecution",
    text: phase === "started" ? "running checks" : "checks complete",
    media: [],
    raw: null,
  };
}

function turn(id: string, status: string, items: TranscriptItem[] = []): TranscriptTurn {
  return {
    id,
    status,
    startedAt: 1_000,
    completedAt: null,
    durationMs: null,
    items,
    error: null,
  };
}

function summary(status = "running"): SessionSummary {
  return {
    id: "session-1",
    title: "Synthetic ordered session",
    cwd: "/workspace",
    nativeProjectId: null,
    projectId: null,
    source: null,
    updatedAt: 1_000,
    createdAt: 900,
    status: status as SessionSummary["status"],
    model: "gpt-test",
    reasoningEffort: null,
    preview: null,
    liveOwner: null,
    ownership: "unknown",
    rolloutPath: null,
  };
}

function projectorFixture(): OrderedSessionProjector {
  return new OrderedSessionProjector({
    userId: "user-1",
    hostId: "host-1",
    providerId: "codex",
    providerInstanceId: "default",
    sessionId: "session-1",
    agentGeneration: "agent-generation:v1:fixture",
    connectionEpoch: "epoch-1",
  });
}

test("ordered projection never publishes idle before the final assistant item", () => {
  const projector = projectorFixture();
  const initial = projector.observeSnapshot({
    epoch: "epoch-1",
    session: summary("running"),
    turns: [turn("turn-1", "running")],
    usage: {
      used: 100,
      size: 4096,
      totalTokens: 140,
      steps: 1,
      sampledAt: 1000,
      outputTokens: 20,
      lastDurationMs: 500,
      model: "gpt-test",
    },
    at: 1_000,
  });
  assert.equal(initial.event.envelope.schemaVersion, SESSION_PROJECTION_EVENT_SCHEMA);
  assert.equal(initial.event.envelope.hostId, "host-1");
  assert.equal(initial.event.envelope.sessionId, "session-1");
  assert.equal(initial.event.envelope.turnId, "turn-1");
  assert.equal(initial.event.envelope.agentGeneration, "agent-generation:v1:fixture");
  assert.equal(initial.event.envelope.connectionEpoch, "epoch-1");
  assert.equal(initial.event.envelope.sequence, 1);
  assert.equal(initial.event.envelope.observedAtClientMs, 1_000);
  assert.match(initial.event.envelope.eventId, /^session-event:v1:/);
  assert.equal(initial.event.envelope.usageInputs?.outputTokens, 20);
  assert.equal(initial.event.envelope.usageInputs?.lastDurationMs, 500);
  assert.equal(initial.snapshot.projection.watermark, 1);
  assert.equal(initial.snapshot.projection.phase, "executing");
  assert.equal(initial.snapshot.projection.activeTurnId, "turn-1");

  const toolStarted = projector.observeItem({
    turnId: "turn-1",
    item: toolItem("tool-1", "started"),
    phase: "started",
    at: 1_100,
  });
  assert.equal(toolStarted.at(-1)?.envelope.phase, "executing");
  const toolCompleted = projector.observeItem({
    turnId: "turn-1",
    item: toolItem("tool-1", "completed"),
    phase: "completed",
    at: 1_200,
  });
  assert.equal(toolCompleted.at(-1)?.envelope.type, "turn.progress");
  assert.equal(toolCompleted.at(-1)?.envelope.phase, "waiting");
  assert.equal(projector.currentPhase, "waiting");

  const completedBeforeFinal = projector.observeTurnCompleted({
    turnId: "turn-1",
    status: "completed",
    at: 1_300,
  });
  assert.equal(completedBeforeFinal.deferred, true);
  assert.equal(completedBeforeFinal.legacyTurnStatus, null);
  assert.deepEqual(
    completedBeforeFinal.events.map((entry) => entry.envelope.type),
    ["turn.finalizing"],
  );
  const pending = projector.snapshot(0)!.snapshot;
  assert.equal(pending.projection.phase, "finalizing");
  assert.equal(pending.session.status, "running");
  assert.equal(
    projector.observeItem({
      turnId: "turn-1",
      item: toolItem("tool-1", "completed"),
      phase: "completed",
      at: 1_350,
    }).length,
    0,
  );
  assert.deepEqual(
    projector.observeItem({
      turnId: "turn-1",
      item: textItem("final-1", "agentMessage", "late"),
      phase: "completed",
      at: 1_360,
      epoch: "epoch-old",
    }),
    [],
  );
  assert.equal(projector.currentPhase, "finalizing");

  const finalEvents = projector.observeItem({
    turnId: "turn-1",
    item: textItem("final-1", "agentMessage", "Final answer"),
    phase: "completed",
    at: 1_400,
  });
  assert.deepEqual(
    finalEvents.map((entry) => entry.envelope.type),
    ["item.completed", "turn.completed", "final", "status"],
  );
  const sequences = finalEvents.map((entry) => entry.envelope.sequence);
  assert.deepEqual(sequences, [...sequences].sort((left, right) => left - right));
  const terminal = finalEvents.find((entry) => entry.envelope.type === "turn.completed")!;
  assert.equal(terminal.envelope.terminal, true);
  assert.equal(terminal.envelope.terminalEvidence, "final_assistant");
  assert.equal(finalEvents.at(-1)?.envelope.phase, "idle");
  const finalSnapshot = projector.snapshot(0)!.snapshot;
  assert.equal(finalSnapshot.projection.phase, "idle");
  assert.equal(finalSnapshot.projection.activeTurnId, null);
  assert.equal(finalSnapshot.session.status, "idle");
  assert.equal(finalSnapshot.turns[0]?.status, "completed");
  assert.equal(finalSnapshot.turns[0]?.items.at(-1)?.text, "Final answer");
  assert.equal(
    finalSnapshot.projection.finalAssistantTurnIds.includes("turn-1"),
    true,
  );
  const staleDetail = projector.observeSnapshot({
    epoch: "epoch-1",
    session: summary("running"),
    turns: [turn("turn-1", "completed")],
    at: 1_450,
  });
  assert.equal(staleDetail.snapshot.projection.phase, "idle");
  assert.equal(staleDetail.snapshot.turns[0]?.items.at(-1)?.text, "Final answer");
  assert.equal(
    projector.observeTurnStarted({ turnId: "turn-1", at: 1_500 }),
    null,
  );
});

test("commentary items and stale snapshots cannot satisfy final evidence or regress a settled turn", () => {
  const projector = projectorFixture();
  projector.observeSnapshot({
    epoch: "epoch-1",
    session: summary("running"),
    turns: [turn("turn-1", "running")],
    at: 1_000,
  });
  const commentary = {
    ...textItem("commentary-1", "agentMessage", "Checking files"),
    raw: { phase: "commentary" },
  };
  const commentaryEvents = projector.observeItem({
    turnId: "turn-1",
    item: commentary,
    phase: "completed",
    at: 1_100,
  });
  assert.equal(commentaryEvents.at(-1)?.envelope.phase, "executing");

  const deferred = projector.observeTurnCompleted({
    turnId: "turn-1",
    status: "completed",
    at: 1_200,
  });
  assert.equal(deferred.deferred, true);
  assert.equal(deferred.events.at(-1)?.envelope.type, "turn.finalizing");

  const stale = projector.observeSnapshot({
    epoch: "epoch-1",
    session: summary("running"),
    turns: [turn("turn-1", "running")],
    at: 1_300,
  });
  assert.equal(stale.snapshot.projection.phase, "finalizing");
  assert.equal(stale.snapshot.session.status, "running");

  const finalItem = {
    ...textItem("final-1", "agentMessage", "Completed"),
    raw: { phase: "final_answer" },
  };
  const settled = projector.observeItem({
    turnId: "turn-1",
    item: finalItem,
    phase: "completed",
    at: 1_400,
  });
  assert.deepEqual(
    settled.map((entry) => entry.envelope.type),
    ["item.completed", "turn.completed", "final", "status"],
  );
  const snapshot = projector.snapshot(0)!.snapshot;
  const watermark = snapshot.projection.watermark;
  assert.equal(snapshot.session.status, "idle");
  assert.equal(snapshot.turns[0]?.items.at(-1)?.text, "Completed");

  assert.deepEqual(
    projector.observeItem({
      turnId: "turn-1",
      item: toolItem("late-tool", "started"),
      phase: "started",
      at: 1_500,
    }),
    [],
  );
  assert.deepEqual(
    projector.observeTurnCompleted({
      turnId: "turn-1",
      status: "failed",
      at: 1_600,
    }).events,
    [],
  );
  const after = projector.snapshot(0)!.snapshot;
  assert.equal(after.session.status, "idle");
  assert.equal(after.projection.watermark, watermark);
});

test("bounded projection history resets a cursor that fell behind the retained window", () => {
  const projector = projectorFixture();
  projector.observeSnapshot({
    epoch: "epoch-1",
    session: summary("running"),
    turns: [turn("turn-1", "running")],
    at: 1_000,
  });
  for (let index = 0; index < 205; index += 1) {
    projector.observeItem({
      turnId: "turn-1",
      item: toolItem(`tool-${index}`, "started"),
      phase: "started",
      at: 1_100 + index,
    });
  }
  const reset = projector.snapshot(1)!;
  assert.equal(reset.cursorReset, true);
  assert.equal(reset.events.length, 200);
  assert.ok(reset.events[0]!.envelope.sequence > 2);
  assert.equal(reset.nextCursor, reset.snapshot.projection.watermark);
  assert.equal(
    reset.events.every((entry, index, all) =>
      index === 0 || entry.envelope.sequence === all[index - 1]!.envelope.sequence + 1
    ),
    true,
  );
  assert.equal(projector.snapshot(reset.nextCursor)?.cursorReset, false);
});

test("new connection epoch resets sequence and requires a full snapshot", () => {
  const projector = projectorFixture();
  projector.observeSnapshot({
    epoch: "epoch-1",
    session: summary("running"),
    turns: [turn("turn-1", "running")],
    at: 1_000,
  });
  assert.equal(
    projector.switchEpoch("epoch-2"),
    true,
  );
  assert.equal(projector.snapshot(0), null);
  assert.deepEqual(
    projector.observeItem({
      turnId: "turn-1",
      item: toolItem("tool-after-reconnect", "started"),
      phase: "started",
      at: 2_000,
    }),
    [],
  );
  const reset = projector.observeSnapshot({
    epoch: "epoch-2",
    session: summary("idle"),
    turns: [turn("turn-1", "completed")],
    at: 2_100,
  });
  assert.equal(reset.epochReset, false);
  assert.equal(reset.event.envelope.sequence, 1);
  assert.equal(reset.event.envelope.connectionEpoch, "epoch-2");
  assert.equal(reset.snapshot.projection.watermark, 1);
  assert.equal(reset.snapshot.projection.phase, "finalizing");
  assert.equal(reset.snapshot.session.status, "running");
});

test("legacy SSE bridge preserves names while gating idle and adding ordered envelopes", () => {
  const projector = projectorFixture();
  const bridge = new SessionStreamProjectionBridge(projector, "epoch-1");
  const snapshot = bridge.project("snapshot", {
    session: summary("running"),
    turns: [turn("turn-1", "running")],
  });
  assert.equal(snapshot[0]?.event, "snapshot");
  const snapshotData = snapshot[0]?.data as Record<string, unknown>;
  assert.equal(
    (snapshotData.projection as { watermark: number }).watermark,
    1,
  );
  assert.equal(
    (snapshotData.projectionEvent as SessionProjectionEnvelope).eventId.startsWith(
      "session-event:v1:",
    ),
    true,
  );

  const deferred = bridge.project("turn", {
    turnId: "turn-1",
    status: "completed",
  });
  assert.deepEqual(deferred.map((entry) => entry.event), ["session_event"]);
  assert.equal(
    (deferred[0]?.data as SessionProjectionEnvelope).type,
    "turn.finalizing",
  );

  const finalItem = bridge.project("item", {
    turnId: "turn-1",
    phase: "completed",
    item: textItem("final-1", "agentMessage", "Bridge final"),
  });
  assert.deepEqual(
    finalItem.map((entry) => entry.event),
    ["item", "turn", "session_event", "status"],
  );
  const idleStatus = finalItem.at(-1)?.data as {
    status: string;
    projection: SessionProjectionEnvelope;
  };
  assert.equal(idleStatus.status, "idle");
  assert.equal(idleStatus.projection.phase, "idle");
  for (const entry of finalItem.filter((item) => item.event !== "session_event")) {
    assert.ok((entry.data as { projection?: unknown }).projection);
  }
});

test("stale snapshots retain settled finals and keep newer usage", () => {
  const projector = projectorFixture();
  projector.observeSnapshot({
    epoch: "epoch-1",
    session: summary("running"),
    turns: [turn("turn-final", "running")],
    usage: {
      used: 800, size: 4096, totalTokens: 900, steps: 3, sampledAt: 2_000,
      outputTokens: 80, lastDurationMs: 1_000, model: "gpt-test",
    },
    at: 2_000,
  });
  projector.observeItem({
    turnId: "turn-final",
    item: textItem("final-1", "agentMessage", "Authoritative final"),
    phase: "completed",
    at: 2_100,
  });
  projector.observeTurnCompleted({
    turnId: "turn-final", status: "completed", at: 2_200,
  });
  const stale = projector.observeSnapshot({
    epoch: "epoch-1",
    session: summary("running"),
    turns: [],
    usage: {
      used: 100, size: 4096, totalTokens: 120, steps: 1, sampledAt: 1_000,
      outputTokens: 10, lastDurationMs: 500, model: "stale-model",
    },
    at: 2_300,
  }).snapshot;
  assert.equal(stale.turns.some((entry) => entry.id === "turn-final"), true);
  assert.equal(stale.projection.finalAssistantTurnIds.includes("turn-final"), true);
  assert.equal(stale.usage?.sampledAt, 2_000);
  assert.equal(stale.usage?.outputTokens, 80);
});

test("patch completion emits terminal final evidence and final token count", () => {
  const projector = projectorFixture();
  projector.observeSnapshot({
    epoch: "epoch-1",
    session: summary("running"),
    turns: [turn("turn-patch", "running")],
    at: 1_000,
  });
  projector.observeUsage({
    usage: {
      used: 100, size: 4096, totalTokens: 150, steps: 1, sampledAt: 1_100,
      outputTokens: 50, lastDurationMs: 1_000, model: "gpt-test",
    },
    at: 1_100,
  });
  const events = projector.observeTurnPatch({
    session: summary("idle"),
    turns: [{
      ...turn("turn-patch", "completed"),
      items: [textItem("final-patch", "agentMessage", "Patched final")],
    }],
    at: 1_200,
  });
  assert.deepEqual(
    events.map((entry) => entry.envelope.type),
    ["item.completed", "turn.completed", "final", "status"],
  );
  assert.equal(events[0]?.envelope.terminalEvidence, "final_assistant");
  assert.equal(events[1]?.envelope.finalOutputTokens, 50);
  assert.equal(events[2]?.finalAssistantText, "Patched final");
});

test("retired epochs cannot reopen and identity keeps monotonic ordinals", () => {
  const projector = projectorFixture();
  projector.observeSnapshot({
    epoch: "epoch-1", session: summary("running"),
    turns: [turn("turn-epoch", "running")], at: 1_000,
  });
  assert.equal(projector.switchEpoch("epoch-2"), true);
  assert.equal(projector.currentEpochOrdinal, 2);
  assert.equal(projector.switchEpoch("epoch-1"), false);
  assert.equal(projector.currentEpoch, "epoch-2");
  projector.observeSnapshot({
    epoch: "epoch-2", session: summary("running"),
    turns: [turn("turn-epoch", "running")], at: 2_000,
  });
  const watermark = projector.snapshot(0)!.snapshot.projection.watermark;
  const late = projector.observeSnapshot({
    epoch: "epoch-1", session: summary("idle"), turns: [], at: 1_500,
  }).snapshot;
  assert.equal(late.projection.connectionEpoch, "epoch-2");
  assert.equal(late.projection.connectionEpochOrdinal, 2);
  assert.ok(late.projection.watermark > watermark);
  assert.equal(late.turns.some((entry) => entry.id === "turn-epoch"), true);
});

test("projection identities, item budgets, and event bytes are bounded", () => {
  const identity = {
    userId: "user-a", hostId: "host-a", providerId: "codex" as const,
    providerInstanceId: "default", sessionId: "session-a",
    agentGeneration: "generation-a", connectionEpoch: "epoch-a",
  };
  const first = new OrderedSessionProjector(identity);
  const second = new OrderedSessionProjector({ ...identity, providerInstanceId: "secondary" });
  const firstEvent = first.observeSnapshot({
    epoch: "epoch-a", session: summary("idle"), turns: [], at: 1,
  }).event.envelope;
  const secondEvent = second.observeSnapshot({
    epoch: "epoch-a", session: summary("idle"), turns: [], at: 1,
  }).event.envelope;
  assert.notEqual(firstEvent.eventId, secondEvent.eventId);
  assert.equal(firstEvent.userId, "user-a");
  assert.equal(firstEvent.connectionEpochOrdinal, 1);

  const turns = Array.from(
    { length: SESSION_PROJECTION_MAX_TURNS + 5 },
    (_, index) => turn(`budget-${index}`, "completed"),
  );
  const limited = first.observeSnapshot({
    epoch: "epoch-a", session: summary("idle"), turns, at: 2,
  }).snapshot;
  assert.equal(limited.turns.length, SESSION_PROJECTION_MAX_TURNS);
  assert.equal(limited.projection.hasOlder, true);

  const manyItems = Array.from(
    { length: SESSION_PROJECTION_MAX_ITEMS_PER_TURN + 5 },
    (_, index) => toolItem(`item-budget-${index}`, "completed"),
  );
  const itemLimited = first.observeSnapshot({
    epoch: "epoch-a",
    session: summary("idle"),
    turns: [{ ...turn("item-turn", "completed"), items: manyItems }],
    at: 3,
  }).snapshot;
  const itemTurn = itemLimited.turns.find((entry) => entry.id === "item-turn");
  assert.equal(
    itemTurn?.items.length,
    SESSION_PROJECTION_MAX_ITEMS_PER_TURN,
  );

  const huge = "x".repeat(SESSION_PROJECTION_MAX_TEXT_BYTES + 1_000);
  first.observeSnapshot({
    epoch: "epoch-a", session: summary("running"),
    turns: [turn("huge", "running")], at: 4,
  });
  first.observeItem({
    turnId: "huge", item: textItem("huge-final", "agentMessage", huge),
    phase: "completed", at: 5,
  });
  const final = first.observeTurnCompleted({
    turnId: "huge", status: "completed", at: 6,
  }).events.find((entry) => entry.envelope.type === "final");
  assert.ok(
    Buffer.byteLength(final?.finalAssistantText ?? "", "utf8")
      <= SESSION_PROJECTION_MAX_TEXT_BYTES,
  );
});

test("Codex lifecycle notifications take identity and terminal status from params.turn", () => {
  assert.deepEqual(
    codexProjectionStreamInput("turn/started", { turn: { id: "turn-1" } }),
    {
      event: "turn",
      data: { turnId: "turn-1", status: "started", started: true },
    },
  );
  assert.deepEqual(
    codexProjectionStreamInput("turn/completed", {
      turn: { id: "turn-1", status: "failed" },
    }),
    {
      event: "turn",
      data: { turnId: "turn-1", status: "failed", started: false },
    },
  );
  assert.deepEqual(
    codexProjectionStreamInput("item/completed", {
      turnId: "turn-1",
      item: { id: "item-1", type: "agentMessage", text: "final" },
    }),
    {
      event: "item",
      data: {
        turnId: "turn-1",
        item: { id: "item-1", type: "agentMessage", text: "final" },
        phase: "completed",
      },
    },
  );
  assert.equal(
    codexProjectionStreamInput("turn/plan/updated", { turnId: "turn-1" }),
    null,
  );
});

test("projection API exposes watermark, cursor replay, and shared detail snapshot", async () => {
  const userId = "projection-api-user";
  createUser({
    id: userId,
    username: userId,
    passwordHash: "fixture",
    role: "member",
  });
  const host = insertHost(userId, "projection-api-host", {
    name: "projection host",
    kind: "ws",
    wsUrl: "ws://127.0.0.1:1",
  });
  const projector = sessionProjectorFor({
    userId,
    host,
    providerId: "codex",
    sessionId: "session-1",
    connectionEpoch: "api-epoch",
  });
  const bridge = new SessionStreamProjectionBridge(projector, "api-epoch");
  const synthetic = [
    ...bridge.project("snapshot", {
      session: summary("running"),
      turns: [turn("turn-1", "running")],
    }),
    ...bridge.project("item", {
      turnId: "turn-1",
      item: toolItem("tool-1", "started"),
      phase: "started",
    }),
    ...bridge.project("item", {
      turnId: "turn-1",
      item: toolItem("tool-1", "completed"),
      phase: "completed",
    }),
  ];
  const recent = recentSessionProjection(userId, host.id, "session-1", 60_000);
  assert.equal(recent?.projection.phase, "waiting");
  assert.equal(recent?.projection.connectionEpoch, "api-epoch");
  synthetic.push(...bridge.project("turn", {
    turnId: "turn-1",
    status: "completed",
  }));
  synthetic.push(...bridge.project("item", {
    turnId: "turn-1",
    phase: "completed",
    item: textItem("final-1", "agentMessage", "API final"),
  }));
  const envelopes = synthetic.map((entry) => {
    const data = entry.data as Record<string, unknown>;
    return (
      data.schemaVersion === SESSION_PROJECTION_EVENT_SCHEMA
        ? data
        : data.projectionEvent ?? data.projection
    ) as SessionProjectionEnvelope;
  });
  assert.deepEqual(
    synthetic.map((entry) => entry.event),
    [
      "snapshot",
      "item",
      "item",
      "session_event",
      "session_event",
      "item",
      "turn",
      "session_event",
      "status",
    ],
  );
  assert.deepEqual(
    envelopes.map((entry) => entry.sequence),
    [1, 2, 3, 4, 5, 6, 7, 8, 9],
  );
  assert.equal(envelopes.at(-1)?.phase, "idle");
  assert.equal(recentSessionProjection(userId, host.id, "session-1", -1), null);
  assert.equal(
    latestSessionProjection(userId, host.id, "session-1")?.projection.phase,
    "idle",
  );

  const app = express();
  app.use("/api/hosts", sessionProjectionRouter);
  const server = createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fixture has no port");
  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/hosts/${host.id}/sessions/session-1/projection?cursor=1`,
      {
        headers: {
          Cookie: `ch_session=${createSessionToken(userId)}`,
        },
      },
    );
    assert.equal(response.status, 200);
    const body = await response.json() as {
      channel: string;
      snapshot: {
        session: { status: string };
        turns: Array<{ items: Array<{ text: string | null }> }>;
        projection: {
          watermark: number;
          phase: string;
          activeTurnId: string | null;
          finalAssistantTurnIds: string[];
        };
      };
      events: Array<{ envelope: SessionProjectionEnvelope }>;
      nextCursor: number;
      cursorReset: boolean;
    };
    assert.equal(body.channel, "session-projection");
    assert.equal(body.snapshot.projection.phase, "idle");
    assert.equal(body.snapshot.projection.activeTurnId, null);
    assert.equal(body.snapshot.session.status, "idle");
    assert.equal(body.snapshot.projection.finalAssistantTurnIds.includes("turn-1"), true);
    assert.equal(body.snapshot.turns[0]?.items.at(-1)?.text, "API final");
    assert.deepEqual(
      body.events.map((entry) => entry.envelope.sequence),
      [2, 3, 4, 5, 6, 7, 8, 9],
    );
    assert.equal(body.events.every((entry) => entry.envelope.sequence > 1), true);
    assert.equal(
      body.events.every((entry, index, all) =>
        index === 0 || entry.envelope.sequence > all[index - 1]!.envelope.sequence,
      ),
      true,
    );
    assert.equal(body.nextCursor, body.snapshot.projection.watermark);
    assert.equal(body.cursorReset, false);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => error ? reject(error) : resolve()),
    );
  }
});
