import assert from "node:assert/strict";
import test from "node:test";
import type { HostConnection } from "../src/rpc/host-connection.js";
import {
  clearRolloutCache,
} from "../src/rolloutCache.js";
import {
  cachedSession,
  invalidateSessionCache,
  rememberSession,
} from "../src/sessions/cache.js";
import { computeNonRolloutVersion, readSession } from "../src/sessions/read.js";
import { computeStreamPollDelayMs } from "../src/routes/sessions/stream.js";

function makeTimelineConnection(
  hostId: string,
  state: {
    updatedAt: number;
    turns: Array<{ turnId: string; text: string; status?: string }>;
    rpcCalls: number;
  },
): HostConnection {
  return {
    host: {
      id: hostId,
      userId: "u-674",
      config: { name: "mock-ssh", kind: "ssh", sshTarget: "user@example" },
      createdAt: 0,
      updatedAt: 0,
    },
    async request<T>(method: string): Promise<T> {
      if (method === "thread/read") {
        return {
          thread: {
            id: "thread-674",
            title: "Non-rollout thread",
            cwd: "/repo",
            updatedAt: state.updatedAt,
            status: "idle",
            path: null,
          },
        } as T;
      }
      if (method === "thread/timeline/list") {
        state.rpcCalls += 1;
        const data: Array<Record<string, unknown>> = [];
        for (const t of state.turns) {
          data.push({ type: "turnStarted", turnId: t.turnId, startedAt: state.updatedAt - 1000 });
          data.push({
            type: "item",
            turnId: t.turnId,
            item: { id: `${t.turnId}-msg`, type: "agentMessage", text: t.text },
          });
          data.push({
            type: "turnCompleted",
            turnId: t.turnId,
            status: t.status ?? "completed",
            completedAt: state.updatedAt,
          });
        }
        return { data } as T;
      }
      throw new Error(`Unexpected RPC: ${method}`);
    },
  } as unknown as HostConnection;
}

test("#674 idle non-rollout timeline session generates stable version and reuses cache across ticks", async () => {
  clearRolloutCache();
  const hostId = "h-674-idle";
  const threadId = "t-674-idle";
  const state = {
    updatedAt: 1_700_000_000_000,
    turns: [{ turnId: "turn-1", text: "first reply" }],
    rpcCalls: 0,
  };
  const conn = makeTimelineConnection(hostId, state);
  const summary = {
    id: threadId,
    title: "Timeline session",
    cwd: "/repo",
    nativeProjectId: null,
    projectId: null,
    source: null,
    updatedAt: state.updatedAt,
    createdAt: state.updatedAt - 5000,
    status: "idle" as const,
    model: null,
    reasoningEffort: null,
    preview: null,
    liveOwner: null,
    ownership: "unknown" as const,
    rolloutPath: null,
  };

  const first = await readSession(conn, hostId, threadId, {
    turns: 20,
    live: true,
    fresh: true,
    session: summary,
  });
  assert.ok(first.version?.startsWith("timeline:"), `expected timeline version, got ${first.version}`);
  assert.equal(state.rpcCalls, 1);

  for (let i = 0; i < 4; i += 1) {
    const polled = await readSession(conn, hostId, threadId, {
      turns: 20,
      live: true,
      fresh: false,
      session: summary,
    });
    assert.equal(polled.version, first.version);
  }
  assert.equal(state.rpcCalls, 1, "idle non-rollout ticks must reuse cache without re-running RPC");
});

test("#674 invalidateSessionCache forces fresh timeline RPC and version updates on new content", async () => {
  const hostId = "h-674-inv";
  const threadId = "t-674-inv";
  const state = {
    updatedAt: 1_700_000_000_000,
    turns: [{ turnId: "turn-1", text: "v1" }],
    rpcCalls: 0,
  };
  const conn = makeTimelineConnection(hostId, state);
  const summary = {
    id: threadId,
    title: "Timeline session",
    cwd: "/repo",
    nativeProjectId: null,
    projectId: null,
    source: null,
    updatedAt: state.updatedAt,
    createdAt: state.updatedAt - 5000,
    status: "idle" as const,
    model: null,
    reasoningEffort: null,
    preview: null,
    liveOwner: null,
    ownership: "unknown" as const,
    rolloutPath: null,
  };

  const v1 = await readSession(conn, hostId, threadId, {
    turns: 20,
    live: true,
    fresh: true,
    session: summary,
  });
  assert.equal(state.rpcCalls, 1);

  state.turns.push({ turnId: "turn-2", text: "pushed reply" });
  state.updatedAt += 2_000;
  assert.equal(invalidateSessionCache(hostId, threadId), true);
  assert.equal(invalidateSessionCache(hostId, threadId), false);

  const v2 = await readSession(conn, hostId, threadId, {
    turns: 20,
    live: true,
    fresh: false,
    session: { ...summary, updatedAt: state.updatedAt },
  });
  assert.equal(state.rpcCalls, 2);
  assert.notEqual(v2.version, v1.version);
  assert.equal(v2.turns.length, 2);
});

test("#674 running sessions and higher turns limits with hasOlder bypass stale cache", async () => {
  const hostId = "h-674-run";
  const threadId = "t-674-run";
  const state = {
    updatedAt: 1_700_000_000_000,
    turns: [{ turnId: "turn-1", text: "streaming", status: "inProgress" }],
    rpcCalls: 0,
  };
  const conn = makeTimelineConnection(hostId, state);
  const runningSummary = {
    id: threadId,
    title: "Running",
    cwd: "/repo",
    nativeProjectId: null,
    projectId: null,
    source: null,
    updatedAt: state.updatedAt,
    createdAt: state.updatedAt - 5000,
    status: "running" as const,
    model: null,
    reasoningEffort: null,
    preview: null,
    liveOwner: null,
    ownership: "unknown" as const,
    rolloutPath: null,
  };

  await readSession(conn, hostId, threadId, {
    turns: 10,
    live: true,
    fresh: true,
    session: runningSummary,
  });
  assert.equal(state.rpcCalls, 1);

  // Backdate cache entry past the 2.5s running TTL (but still well inside 30s idle TTL).
  const key = `${hostId}:${threadId}`;
  const existing = cachedSession(hostId, threadId)!;
  rememberSession(key, {
    at: Date.now() - 4_000,
    value: existing,
    version: existing.version,
  });
  await readSession(conn, hostId, threadId, {
    turns: 10,
    live: true,
    fresh: false,
    session: runningSummary,
  });
  assert.equal(state.rpcCalls, 2, "running non-rollout session must not wait for 30s idle TTL");

  // Higher turns request with hasOlder=true must bypass fresh cache.
  rememberSession(key, {
    at: Date.now(),
    value: { ...existing, session: { ...existing.session, status: "idle" }, hasOlder: true },
    version: "timeline:1:idle:1:turn-1:completed:1:m1:1",
  });
  await readSession(conn, hostId, threadId, {
    turns: 50,
    live: true,
    fresh: false,
    session: { ...runningSummary, status: "idle" },
  });
  assert.equal(state.rpcCalls, 3, "higher turns limit on truncated cache must refetch");

  // Streaming text delta changes the non-rollout fingerprint.
  const fp1 = computeNonRolloutVersion(
    "timeline",
    { updatedAt: 1, status: "running" },
    [{ id: "t1", status: "inProgress", startedAt: 1, completedAt: null, durationMs: null, error: null, items: [{ id: "m1", type: "agentMessage", text: "abc", media: [], raw: null }] }],
  );
  const fp2 = computeNonRolloutVersion(
    "timeline",
    { updatedAt: 1, status: "running" },
    [{ id: "t1", status: "inProgress", startedAt: 1, completedAt: null, durationMs: null, error: null, items: [{ id: "m1", type: "agentMessage", text: "abcdef", media: [], raw: null }] }],
  );
  assert.notEqual(fp1, fp2);
});

test("#674 computeStreamPollDelayMs backs off 8s->16s->32s->60s when idle and resets when active", () => {
  assert.equal(computeStreamPollDelayMs({ status: "idle", externalBusy: false, unchangedTicks: 0, lastSnapshotElapsedMs: 120 }), 8_000);
  assert.equal(computeStreamPollDelayMs({ status: "idle", externalBusy: false, unchangedTicks: 1, lastSnapshotElapsedMs: 120 }), 16_000);
  assert.equal(computeStreamPollDelayMs({ status: "idle", externalBusy: false, unchangedTicks: 2, lastSnapshotElapsedMs: 120 }), 32_000);
  assert.equal(computeStreamPollDelayMs({ status: "idle", externalBusy: false, unchangedTicks: 3, lastSnapshotElapsedMs: 120 }), 60_000);
  assert.equal(computeStreamPollDelayMs({ status: "idle", externalBusy: false, unchangedTicks: 9, lastSnapshotElapsedMs: 120 }), 60_000);
  assert.equal(computeStreamPollDelayMs({ status: "running", externalBusy: false, unchangedTicks: 9, lastSnapshotElapsedMs: 120 }), 2_500);
  assert.equal(computeStreamPollDelayMs({ status: "waiting", externalBusy: false, unchangedTicks: 9, lastSnapshotElapsedMs: 120 }), 2_500);
});
