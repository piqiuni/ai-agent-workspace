import assert from "node:assert/strict";
import test from "node:test";

import { configureHubClient, createHubClient } from "../src/lib/api";
import { connectEventStream, type StreamHandle } from "../src/lib/sse";
import {
  SESSION_PROJECTION_EVENT_SCHEMA,
  SessionProjectionClient,
  SessionProjectionStreamGuard,
  projectionUiStatus,
  readSessionProjectionEnvelope,
  readSessionProjectionMetadata,
  type SessionProjectionEnvelope,
  type SessionProjectionMetadata,
} from "../src/lib/sessionProjection";

function envelope(input: {
  sequence: number;
  type: string;
  phase: SessionProjectionEnvelope["phase"];
  epoch?: string;
  ordinal?: number;
  turnId?: string | null;
  terminal?: boolean;
  evidence?: string;
  itemType?: string | null;
  hostId?: string;
  sessionId?: string;
  generation?: string;
}): SessionProjectionEnvelope {
  return {
    schemaVersion: SESSION_PROJECTION_EVENT_SCHEMA,
    eventId: `session-event:v1:test:${input.epoch ?? "epoch-1"}:${input.sequence}`,
    userId: "user-a",
    hostId: input.hostId ?? "remote-host",
    sessionId: input.sessionId ?? "session-1",
    turnId: input.turnId === undefined ? "turn-1" : input.turnId,
    agentGeneration: input.generation ?? "agent-generation:v1:test",
    connectionEpoch: input.epoch ?? "epoch-1",
    connectionEpochOrdinal: input.ordinal ?? (input.epoch === "epoch-2" ? 2 : 1),
    sequence: input.sequence,
    observedAtClientMs: 10_000 + input.sequence,
    type: input.type,
    phase: input.phase,
    terminal: input.terminal === true,
    terminalEvidence: input.evidence ?? "none",
    itemId: input.itemType ? `item-${input.itemType}` : null,
    itemType: input.itemType ?? null,
  };
}

function snapshotMetadata(
  overrides: Partial<SessionProjectionMetadata> = {},
): SessionProjectionMetadata {
  const metadata = {
    schemaVersion: SESSION_PROJECTION_EVENT_SCHEMA,
    userId: "user-a",
    hostId: "remote-host",
    sessionId: "session-1",
    agentGeneration: "agent-generation:v1:test",
    connectionEpoch: "epoch-1",
    connectionEpochOrdinal: 1,
    watermark: 1,
    observedAtClientMs: 10_001,
    phase: "executing",
    activeTurnId: "turn-1",
    hasOlder: false,
    settledTurnIds: [],
    finalAssistantTurnIds: [],
    ...overrides,
  };
  metadata.connectionEpochOrdinal =
    overrides.connectionEpochOrdinal
    ?? (metadata.connectionEpoch === "epoch-2" ? 2 : 1);
  return metadata;
}

test("fixed synthetic stream ignores reorder/duplicates and gates idle on final evidence", () => {
  const client = new SessionProjectionClient();
  const snapshot = envelope({ sequence: 1, type: "snapshot", phase: "executing" });
  const metadata = snapshotMetadata();
  assert.equal(
    client.observeSnapshot(metadata, snapshot).accept,
    true,
  );

  const toolCompleted = envelope({
    sequence: 2,
    type: "item.completed",
    phase: "waiting",
    itemType: "commandExecution",
  });
  assert.equal(client.accept(toolCompleted).accept, true);
  assert.equal(client.currentPhase, "waiting");
  assert.equal(client.canShowIdle("turn-1"), false);
  assert.equal(
    projectionUiStatus(client.currentPhase, client.canShowIdle("turn-1")),
    "waiting",
  );

  const invalidEarlyCompletion = envelope({
    sequence: 3,
    type: "turn.completed",
    phase: "idle",
    terminal: true,
    evidence: "final_assistant",
  });
  assert.deepEqual(client.accept(invalidEarlyCompletion), {
    accept: false,
    duplicate: false,
    resync: true,
  });
  assert.equal(client.canShowIdle("turn-1"), false);

  // A snapshot may resync after the gap and restore the authoritative watermark.
  const resyncMetadata = snapshotMetadata({
    connectionEpoch: "epoch-2",
    watermark: 4,
    phase: "finalizing",
  });
  const resyncEnvelope = envelope({
    sequence: 4,
    type: "snapshot",
    phase: "finalizing",
    epoch: "epoch-2",
  });
  assert.equal(client.observeSnapshot(resyncMetadata, resyncEnvelope).accept, true);

  const finalItem = envelope({
    sequence: 5,
    type: "item.completed",
    phase: "finalizing",
    epoch: "epoch-2",
    itemType: "agentMessage",
    evidence: "final_assistant",
  });
  assert.equal(client.accept(finalItem).accept, true);
  assert.equal(client.canShowIdle("turn-1"), true);
  const completed = envelope({
    sequence: 6,
    type: "turn.completed",
    phase: "idle",
    epoch: "epoch-2",
    terminal: true,
    evidence: "final_assistant",
  });
  assert.equal(client.accept(completed).accept, true);
  assert.equal(
    projectionUiStatus(client.currentPhase, client.canShowIdle("turn-1")),
    "idle",
  );

  assert.deepEqual(client.accept(completed), {
    accept: false,
    duplicate: true,
    resync: false,
  });
  assert.deepEqual(
    client.accept(envelope({
      sequence: 7,
      type: "item.started",
      phase: "executing",
      epoch: "epoch-2",
      itemType: "reasoning",
    })),
    { accept: false, duplicate: true, resync: false },
  );
  assert.equal(client.currentPhase, "idle");
  assert.equal(
    client.accept(envelope({
      sequence: 8,
      type: "turn.started",
      phase: "executing",
      epoch: "epoch-2",
      turnId: "turn-2",
    })).accept,
    true,
  );
  assert.deepEqual(
    client.accept(envelope({
      sequence: 10,
      type: "item.started",
      phase: "executing",
      epoch: "epoch-2",
      turnId: "turn-2",
    })),
    { accept: false, duplicate: false, resync: true },
  );
  assert.deepEqual(
    client.accept(envelope({
      sequence: 9,
      type: "item.started",
      phase: "executing",
      epoch: "epoch-1",
    })),
    { accept: false, duplicate: true, resync: false },
  );
});

test("snapshot metadata and legacy event envelopes are readable without changing legacy payloads", () => {
  const metadata = snapshotMetadata();
  const snapshotEnvelope = envelope({ sequence: 1, type: "snapshot", phase: "executing" });
  const snapshotData = {
    session: { id: "session-1" },
    turns: [],
    projection: metadata,
    projectionEvent: snapshotEnvelope,
  };
  assert.deepEqual(readSessionProjectionMetadata(snapshotData), metadata);
  assert.deepEqual(readSessionProjectionEnvelope(snapshotData), snapshotEnvelope);

  const itemEnvelope = envelope({
    sequence: 2,
    type: "item.completed",
    phase: "waiting",
    itemType: "commandExecution",
  });
  const legacyItem = {
    turnId: "turn-1",
    item: { id: "item-commandExecution", type: "commandExecution" },
    projection: itemEnvelope,
  };
  assert.deepEqual(readSessionProjectionEnvelope(legacyItem), itemEnvelope);
});

test("stream guard fences host/session/generation and allows an empty idle snapshot", () => {
  const guard = new SessionProjectionStreamGuard({
    hostId: "remote-host",
    sessionId: "session-1",
  });
  const snapshot = envelope({
    sequence: 1,
    type: "snapshot",
    phase: "idle",
    turnId: null,
  });
  const metadata = snapshotMetadata({
    watermark: 1,
    phase: "idle",
    activeTurnId: null,
  });
  const accepted = guard.onEvent("snapshot", {
    projection: metadata,
    projectionEvent: snapshot,
  });
  assert.equal(accepted.accept, true);
  assert.equal(accepted.status, "idle");
  assert.equal(guard.canShowIdle(null), true);

  for (const wrong of [
    envelope({ sequence: 2, type: "turn.started", phase: "executing", hostId: "other-host" }),
    envelope({ sequence: 2, type: "turn.started", phase: "executing", sessionId: "other-session" }),
    envelope({
      sequence: 2,
      type: "turn.started",
      phase: "executing",
      generation: "agent-generation:v1:other",
    }),
  ]) {
    const decision = guard.onEvent("turn", { projection: wrong });
    assert.equal(decision.accept, false);
    assert.equal(decision.resync, false);
  }
  const gap = guard.onEvent("turn", {
    projection: envelope({ sequence: 3, type: "turn.started", phase: "executing" }),
  });
  assert.equal(gap.accept, false);
  assert.equal(gap.resync, true);
});

test("synthetic SSE stream resyncs after a cursor gap without accepting the gap frame", async () => {
  const originalWindow = globalThis.window;
  Object.assign(globalThis, {
    window: {
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
    },
  });
  let requests = 0;
  const metadata = (watermark: number, phase: "executing" | "finalizing", activeTurnId: string | null) => ({
    schemaVersion: SESSION_PROJECTION_EVENT_SCHEMA,
    hostId: "remote-host",
    sessionId: "session-1",
    agentGeneration: "agent-generation:v1:test",
    connectionEpoch: "epoch-1",
    watermark,
    observedAtClientMs: 10_000 + watermark,
    phase,
    activeTurnId,
    hasOlder: false,
    settledTurnIds: [],
    finalAssistantTurnIds: [],
  });
  const frame = (event: string, data: unknown) =>
    `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  const snapshotData = (watermark: number, phase: "executing" | "finalizing", activeTurnId: string | null) => ({
    projection: metadata(watermark, phase, activeTurnId),
    projectionEvent: envelope({
      sequence: watermark,
      type: "snapshot",
      phase,
    }),
  });

  configureHubClient(createHubClient({
    fetcher: async () => {
      requests += 1;
      if (requests === 1) {
        return new Response([
          frame("snapshot", snapshotData(1, "executing", "turn-1")),
          frame("item", {
            turnId: "turn-1",
            item: { id: "tool-1", type: "commandExecution" },
            projection: envelope({ sequence: 2, type: "item.completed", phase: "waiting" }),
          }),
          frame("item", {
            turnId: "turn-1",
            item: { id: "tool-2", type: "commandExecution" },
            projection: envelope({ sequence: 4, type: "item.completed", phase: "waiting" }),
          }),
        ].join(""));
      }
      return new Response([
        frame("snapshot", snapshotData(4, "finalizing", "turn-1")),
        frame("item", {
          turnId: "turn-1",
          item: { id: "final-1", type: "agentMessage", text: "Final" },
          projection: envelope({
            sequence: 5,
            type: "item.completed",
            phase: "finalizing",
            itemType: "agentMessage",
            evidence: "final_assistant",
          }),
        }),
        frame("turn", {
          turnId: "turn-1",
          status: "completed",
          projection: envelope({
            sequence: 6,
            type: "turn.completed",
            phase: "idle",
            terminal: true,
            evidence: "final_assistant",
          }),
        }),
        frame("status", {
          threadId: "session-1",
          status: "idle",
          projection: envelope({ sequence: 7, type: "status", phase: "idle" }),
        }),
      ].join(""));
    },
  }));

  const guard = new SessionProjectionStreamGuard({
    hostId: "remote-host",
    sessionId: "session-1",
  });
  const applied: number[] = [];
  const statuses: string[] = [];
  let handle: StreamHandle | null = null;
  let timeout: ReturnType<typeof setTimeout> | null = null;
  const completed = Promise.withResolvers<void>();
  try {
    handle = connectEventStream("/fixture/session-projection", {
      onPhase: () => {},
      onEvent: (event, data) => {
        const projected = guard.onEvent(event, data);
        if (!projected.accept) {
          if (projected.resync) handle?.retry({ resetCursor: true });
          return;
        }
        if (projected.status) statuses.push(projected.status);
        if (projected.envelope) {
          applied.push(projected.envelope.sequence);
          if (projected.envelope.sequence === 7) {
            handle?.close();
            completed.resolve();
          }
        }
      },
    });
    await Promise.race([
      completed.promise,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          reject(new Error(`synthetic stream timeout: requests=${requests} applied=${applied.join(",")}`));
        }, 1_500);
      }),
    ]);
    if (timeout) clearTimeout(timeout);
    assert.equal(requests, 2);
    assert.deepEqual(applied, [1, 2, 4, 5, 6, 7]);
    assert.equal(statuses.at(-1), "idle");
  } finally {
    if (timeout) clearTimeout(timeout);
    handle?.close();
    if (originalWindow) globalThis.window = originalWindow;
    else delete (globalThis as { window?: unknown }).window;
  }
});

test("patch projection accepts idle only after terminal final evidence", () => {
  const guard = new SessionProjectionStreamGuard({
    userId: "user-a",
    hostId: "remote-host",
    sessionId: "session-1",
  });
  assert.equal(guard.onEvent("snapshot", {
    projection: snapshotMetadata(),
    projectionEvent: envelope({ sequence: 1, type: "snapshot", phase: "executing" }),
  }).accept, true);

  const completed = guard.onEvent("patch", {
    projectionEvents: [
      envelope({
        sequence: 2,
        type: "item.completed",
        phase: "finalizing",
        evidence: "final_assistant",
        itemType: "agentMessage",
      }),
      envelope({
        sequence: 3,
        type: "turn.completed",
        phase: "idle",
        terminal: true,
        evidence: "final_assistant",
      }),
      envelope({ sequence: 4, type: "status", phase: "idle" }),
    ],
  });
  assert.equal(completed.accept, true);
  assert.equal(completed.status, "idle");
  assert.equal(guard.canShowIdle("turn-1"), true);
});

test("a rejected patch returns the accepted projection prefix for downstream subscribers", () => {
  const guard = new SessionProjectionStreamGuard({
    userId: "user-a",
    hostId: "remote-host",
    sessionId: "session-1",
  });
  guard.onEvent("snapshot", {
    projection: snapshotMetadata(),
    projectionEvent: envelope({ sequence: 1, type: "snapshot", phase: "executing" }),
  });
  const partial = guard.onEvent("patch", {
    projectionEvents: [
      envelope({ sequence: 2, type: "turn.progress", phase: "executing" }),
      envelope({ sequence: 4, type: "turn.progress", phase: "executing" }),
    ],
  });
  assert.equal(partial.accept, false);
  assert.equal(partial.resync, true);
  assert.deepEqual(partial.envelopes.map((entry) => entry.sequence), [2]);

  const next = guard.onEvent("turn", {
    projection: envelope({ sequence: 3, type: "turn.progress", phase: "executing" }),
  });
  assert.equal(next.accept, true);
  assert.equal(next.envelope?.sequence, 3);
});

test("projection client rejects lower epoch ordinals", () => {
  const client = new SessionProjectionClient({
    userId: "user-a",
    hostId: "remote-host",
    sessionId: "session-1",
  });
  const secondEpoch = envelope({
    sequence: 1,
    type: "snapshot",
    phase: "idle",
    epoch: "epoch-2",
    ordinal: 2,
  });
  assert.equal(client.observeSnapshot(
    snapshotMetadata({
      connectionEpoch: "epoch-2",
      connectionEpochOrdinal: 2,
      watermark: 1,
      phase: "idle",
      activeTurnId: null,
    }),
    secondEpoch,
  ).accept, true);
  const oldEpoch = envelope({
    sequence: 1,
    type: "snapshot",
    phase: "idle",
    epoch: "epoch-1",
    ordinal: 1,
  });
  const decision = client.observeSnapshot(
    snapshotMetadata({
      connectionEpoch: "epoch-1",
      connectionEpochOrdinal: 1,
      watermark: 1,
      phase: "idle",
      activeTurnId: null,
    }),
    oldEpoch,
  );
  assert.equal(decision.accept, false);
  assert.equal(client.currentEpoch, "epoch-2");
});
