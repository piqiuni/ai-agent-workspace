import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import express, { type Request } from "express";

import { listenOnEphemeralPort } from "./ephemeral-port.js";

const tempBase = await realpath(tmpdir());
const temp = await mkdtemp(path.join(tempBase, "session-projection-tps-"));
process.env.CODEX_HUB_DATA = temp;
process.env.CODEX_HUB_SECRET = "session-projection-tps-bridge-secret";

const { createUser, db, insertHost } = await import("../src/db.js");
const { createSessionToken } = await import("../src/auth.js");
const { createUsageRouter } = await import("../src/routes/usage.js");
const {
  clearSessionProjectionRegistryForTests,
  sessionProjectorFor,
} = await import("../src/sessionProjection/registry.js");
const {
  installSessionProjectionTpsBridge,
} = await import("../src/usage/sessionProjectionTpsBridge.js");
const {
  resetTrustedTpsMetrics,
} = await import("../src/usage/trustedTpsStore.js");
import type { TrustedTpsReceiptClock } from "../src/usage/trustedTpsStore.js";
const {
  recordSpeedEvent,
  resetSpeedTracker,
} = await import("../src/usage/speedTracker.js");
import type {
  SessionSummary,
  TranscriptItem,
  TranscriptTurn,
} from "../src/sessions.js";

const fixedNow = Date.parse("2026-12-05T15:00:00.000Z");
const userId = "tps-bridge-user";
const sessionId = "tps-bridge-session";
const turnId = "tps-bridge-turn";
const user = createUser({
  id: userId,
  username: userId,
  passwordHash: "fixture",
  role: "member",
});
const host = insertHost(userId, "tps-bridge-host", {
  name: "TPS Bridge Host",
  kind: "ws",
  wsUrl: "ws://127.0.0.1:1",
});
const token = createSessionToken(user.id);

function textItem(id: string, type: "userMessage" | "agentMessage", text: string): TranscriptItem {
  return { id, type, text, media: [], raw: null };
}

function summary(status = "running"): SessionSummary {
  return {
    id: sessionId,
    title: "TPS bridge session",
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

function turn(status: string, items: TranscriptItem[] = []): TranscriptTurn {
  return {
    id: turnId,
    status,
    startedAt: 1_000,
    completedAt: null,
    durationMs: null,
    items,
    error: null,
  };
}

function usage(outputTokens: number, sampledAt: number, lastDurationMs = 60_000) {
  return {
    used: 100,
    size: 4096,
    totalTokens: 500,
    steps: 1,
    sampledAt,
    outputTokens,
    lastDurationMs,
    model: "gpt-test",
  };
}

function buildApp(tpsClock: TrustedTpsReceiptClock): express.Express {
  const app = express();
  app.use(express.json({ limit: "2mb" }));
  app.use((req: Request, _res, next) => {
    const header = req.headers.cookie ?? "";
    const cookies: Record<string, string> = {};
    for (const part of header.split(";")) {
      const index = part.indexOf("=");
      if (index > 0) cookies[part.slice(0, index).trim()] = part.slice(index + 1).trim();
    }
    (req as Request & { cookies: Record<string, string> }).cookies = cookies;
    next();
  });
  app.use(
    "/api/usage",
    createUsageRouter({ now: () => fixedNow, tpsClock }),
  );
  return app;
}

async function openServer(
  tpsClock: TrustedTpsReceiptClock,
): Promise<{ server: ReturnType<typeof createServer>; base: string }> {
  const listener = await listenOnEphemeralPort(() => createServer(buildApp(tpsClock)));
  return {
    server: listener.server as ReturnType<typeof createServer>,
    base: listener.url,
  };
}

test.after(async () => {
  clearSessionProjectionRegistryForTests();
  resetTrustedTpsMetrics();
  resetSpeedTracker();
  db.close();
  const target = await realpath(temp);
  assert.equal(path.dirname(target), tempBase);
  assert.match(path.basename(target), /^session-projection-tps-/);
  await rm(target, { recursive: true, force: true });
});

test("projector records flow through one bridge into /api/usage/speed without provider-clock fabrication", async () => {
  clearSessionProjectionRegistryForTests();
  resetTrustedTpsMetrics();
  resetSpeedTracker();
  let monotonicMs = 0;
  let clockCalls = 0;
  const tpsClock: TrustedTpsReceiptClock = {
    clockDomain: "gateway:projection-test",
    nowMonotonicMs: () => {
      clockCalls += 1;
      return monotonicMs;
    },
  };
  const unsubscribe = installSessionProjectionTpsBridge({ clock: tpsClock });
  const projector = sessionProjectorFor({
    userId,
    host,
    providerId: "codex",
    sessionId,
    connectionEpoch: "epoch-1",
  });

  try {
    monotonicMs = 0;
    projector.observeSnapshot({
      epoch: "epoch-1",
      session: summary("idle"),
      turns: [],
      usage: usage(100, 1_000),
      at: 1_000,
    });
    monotonicMs = 1_000;
    projector.observeTurnStarted({ turnId, at: 1_100 });
    monotonicMs = 2_000;
    projector.observeUsage({ usage: usage(110, 1_200), at: 1_200 });
    monotonicMs = 3_000;
    projector.observeUsage({ usage: usage(130, 1_300), at: 1_300 });
    monotonicMs = 4_000;
    projector.observeTurnCompleted({ turnId, status: "completed", at: 1_400 });
    monotonicMs = 4_500;
    projector.observeItem({
      turnId,
      phase: "completed",
      item: textItem("final-1", "agentMessage", "Final"),
      at: 4_500,
    });

    recordSpeedEvent({
      userId,
      hostId: host.id,
      hostName: host.config.name,
      provider: "codex",
      sessionId,
      model: "gpt-test",
      deltaOutputTokens: 0,
      active: true,
      timestamp: fixedNow,
    });
    // turn.started + two usage samples + final = four mapped envelopes.
    // turn.completed/status do not create duplicate TPS events for the final.
    assert.equal(clockCalls, 4);

    const { server, base } = await openServer(tpsClock);
    try {
      const response = await fetch(`${base}/api/usage/speed`, {
        headers: { Cookie: `ch_session=${token}` },
      });
      assert.equal(response.status, 200);
      const snapshot = await response.json() as {
        trustedTps: {
          provider: {
            value: number | null;
            state: string;
            reason: string | null;
          };
          display: {
            value: number | null;
            tokens: number | null;
            windowMs: number | null;
            source: string;
          };
          endToEnd: {
            value: number | null;
            tokens: number | null;
            windowMs: number | null;
            source: string;
          };
        };
        activeSessions: Array<{
          sessionId: string;
          trustedTps?: {
            display: { value: number | null };
            endToEnd: { value: number | null };
          };
        }>;
      };
      assert.equal(snapshot.trustedTps.provider.value, null);
      assert.equal(snapshot.trustedTps.provider.state, "unavailable");
      assert.equal(snapshot.trustedTps.provider.reason, "missing_provider_usage");
      assert.equal(snapshot.trustedTps.display.source, "gateway_stream");
      assert.equal(snapshot.trustedTps.display.value, 20);
      assert.equal(snapshot.trustedTps.display.tokens, 20);
      assert.equal(snapshot.trustedTps.display.windowMs, 1_000);
      assert.equal(snapshot.trustedTps.endToEnd.source, "gateway_dispatch_terminal");
      assert.equal(snapshot.trustedTps.endToEnd.tokens, 30);
      assert.equal(snapshot.trustedTps.endToEnd.windowMs, 3_500);
      assert.equal(snapshot.trustedTps.endToEnd.value, 8.571);
      const active = snapshot.activeSessions.find((item) => item.sessionId === sessionId);
      assert.equal(active?.trustedTps?.display.value, 20);
      assert.equal(active?.trustedTps?.endToEnd.value, 8.571);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    unsubscribe();
    resetTrustedTpsMetrics();
    resetSpeedTracker();
  }
});

test("new session final tokens are preserved when the first turn starts before usage", async () => {
  clearSessionProjectionRegistryForTests();
  resetTrustedTpsMetrics();
  resetSpeedTracker();
  let monotonicMs = 0;
  const tpsClock: TrustedTpsReceiptClock = {
    clockDomain: "gateway:fresh-session-test",
    nowMonotonicMs: () => monotonicMs,
  };
  const unsubscribe = installSessionProjectionTpsBridge({ clock: tpsClock });
  const projector = sessionProjectorFor({
    userId,
    host,
    providerId: "codex",
    sessionId,
    connectionEpoch: "epoch-fresh",
  });

  try {
    monotonicMs = 0;
    projector.observeSnapshot({
      epoch: "epoch-fresh",
      session: summary("idle"),
      turns: [],
      usage: null,
      at: 1_000,
    });
    monotonicMs = 1_000;
    projector.observeSnapshot({
      epoch: "epoch-fresh",
      session: summary("running"),
      turns: [turn("running")],
      usage: null,
      at: 1_100,
    });
    monotonicMs = 3_000;
    projector.observeUsage({ usage: usage(43, 1_200), at: 1_200 });
    monotonicMs = 4_000;
    projector.observeTurnCompleted({ turnId, status: "completed", at: 1_400 });
    monotonicMs = 5_000;
    projector.observeItem({
      turnId,
      phase: "completed",
      item: textItem("final-fresh", "agentMessage", "Final fresh"),
      at: 5_000,
    });
    recordSpeedEvent({
      userId,
      hostId: host.id,
      hostName: host.config.name,
      provider: "codex",
      sessionId,
      model: "gpt-test",
      deltaOutputTokens: 43,
      active: false,
      timestamp: fixedNow,
    });

    const { server, base } = await openServer(tpsClock);
    try {
      const response = await fetch(`${base}/api/usage/speed`, {
        headers: { Cookie: `ch_session=${token}` },
      });
      assert.equal(response.status, 200);
      const snapshot = await response.json() as {
        trustedTps: {
          display: { state: string; reason: string | null };
          endToEnd: { value: number | null; tokens: number | null; windowMs: number | null };
        };
      };
      assert.equal(snapshot.trustedTps.display.state, "unavailable");
      assert.ok(
        ["missing_display_samples", "insufficient_display_interval"].includes(
          snapshot.trustedTps.display.reason ?? "",
        ),
      );
      assert.equal(snapshot.trustedTps.endToEnd.tokens, 43);
      assert.equal(snapshot.trustedTps.endToEnd.windowMs, 4_000);
      assert.equal(snapshot.trustedTps.endToEnd.value, 10.75);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    unsubscribe();
    resetTrustedTpsMetrics();
    resetSpeedTracker();
  }
});

test("reconnect snapshots advance cumulative tokens once and preserve the turn baseline", async () => {
  clearSessionProjectionRegistryForTests();
  resetTrustedTpsMetrics();
  resetSpeedTracker();
  let monotonicMs = 0;
  const tpsClock: TrustedTpsReceiptClock = {
    clockDomain: "gateway:reconnect-test",
    nowMonotonicMs: () => monotonicMs,
  };
  const unsubscribe = installSessionProjectionTpsBridge({ clock: tpsClock });
  const projector = sessionProjectorFor({
    userId,
    host,
    providerId: "codex",
    sessionId,
    connectionEpoch: "epoch-1",
  });

  try {
    monotonicMs = 0;
    projector.observeSnapshot({
      epoch: "epoch-1",
      session: summary("idle"),
      turns: [],
      usage: usage(100, 1_000),
      at: 1_000,
    });
    monotonicMs = 1_000;
    projector.observeTurnStarted({ turnId, at: 1_100 });
    monotonicMs = 2_000;
    projector.observeUsage({ usage: usage(110, 1_200), at: 1_200 });

    assert.equal(projector.switchEpoch("epoch-2"), true);
    monotonicMs = 3_000;
    projector.observeSnapshot({
      epoch: "epoch-2",
      session: summary("running"),
      turns: [turn("running")],
      usage: usage(120, 1_300),
      at: 1_300,
    });
    // Replayed identical cumulative snapshot must not advance the display sample.
    monotonicMs = 4_000;
    projector.observeSnapshot({
      epoch: "epoch-2",
      session: summary("running"),
      turns: [turn("running")],
      usage: usage(120, 1_300),
      at: 1_400,
    });
    monotonicMs = 5_000;
    projector.observeUsage({ usage: usage(130, 1_500), at: 1_500 });
    monotonicMs = 7_000;
    projector.observeTurnCompleted({ turnId, status: "completed", at: 1_600 });
    monotonicMs = 7_100;
    projector.observeItem({
      turnId,
      phase: "completed",
      item: textItem("final-2", "agentMessage", "Reconnected final"),
      at: 7_100,
    });

    const { server, base } = await openServer(tpsClock);
    try {
      const response = await fetch(`${base}/api/usage/speed`, {
        headers: { Cookie: `ch_session=${token}` },
      });
      const snapshot = await response.json() as {
        trustedTps: {
          display: { value: number | null; tokens: number | null; windowMs: number | null };
          endToEnd: { value: number | null; tokens: number | null; windowMs: number | null };
        };
      };
      assert.equal(snapshot.trustedTps.display.tokens, 20);
      assert.equal(snapshot.trustedTps.display.windowMs, 3_000);
      assert.equal(snapshot.trustedTps.display.value, 6.667);
      assert.equal(snapshot.trustedTps.endToEnd.tokens, 30);
      assert.equal(snapshot.trustedTps.endToEnd.value, 4.918);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    unsubscribe();
    resetTrustedTpsMetrics();
    resetSpeedTracker();
  }
});

test("projector eviction resets the bridge high-water state for a recreated session", async () => {
  clearSessionProjectionRegistryForTests();
  resetTrustedTpsMetrics();
  resetSpeedTracker();
  let monotonicMs = 0;
  const tpsClock: TrustedTpsReceiptClock = {
    clockDomain: "gateway:eviction-test",
    nowMonotonicMs: () => monotonicMs,
  };
  const unsubscribe = installSessionProjectionTpsBridge({ clock: tpsClock });
  try {
    let projector = sessionProjectorFor({
      userId,
      host,
      providerId: "codex",
      sessionId,
      connectionEpoch: "epoch-old",
    });
    projector.observeSnapshot({
      epoch: "epoch-old",
      session: summary("idle"),
      turns: [],
      usage: usage(100, 1_000),
      at: 1_000,
    });
    projector.observeTurnStarted({ turnId, at: 1_100 });

    clearSessionProjectionRegistryForTests();
    projector = sessionProjectorFor({
      userId,
      host,
      providerId: "codex",
      sessionId,
      connectionEpoch: "epoch-restart",
    });
    monotonicMs = 2_000;
    projector.observeSnapshot({
      epoch: "epoch-restart",
      session: summary("idle"),
      turns: [],
      usage: usage(200, 2_000),
      at: 2_000,
    });
    monotonicMs = 3_000;
    projector.observeTurnStarted({ turnId, at: 2_100 });
    monotonicMs = 4_000;
    projector.observeUsage({ usage: usage(210, 2_200), at: 2_200 });
    monotonicMs = 5_000;
    projector.observeUsage({ usage: usage(220, 2_300), at: 2_300 });
    monotonicMs = 6_000;
    projector.observeTurnCompleted({ turnId, status: "completed", at: 2_300 });
    monotonicMs = 6_100;
    projector.observeItem({
      turnId,
      phase: "completed",
      item: textItem("final-restart", "agentMessage", "Restarted final"),
      at: 2_400,
    });

    const { server, base } = await openServer(tpsClock);
    try {
      const response = await fetch(`${base}/api/usage/speed`, {
        headers: { Cookie: `ch_session=${token}` },
      });
      const snapshot = await response.json() as {
        trustedTps: {
          display: { tokens: number | null; value: number | null };
          endToEnd: { tokens: number | null; value: number | null };
        };
      };
      assert.equal(snapshot.trustedTps.display.tokens, 10);
      assert.equal(snapshot.trustedTps.endToEnd.tokens, 20);
      assert.ok((snapshot.trustedTps.endToEnd.value ?? 0) > 0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    unsubscribe();
    resetTrustedTpsMetrics();
    resetSpeedTracker();
  }
});
