import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  resolveConversationForkKind,
  runningSourceBlocksFork,
} from "../src/conversationForks.js";
import type { HostConnection } from "../src/rpc/host-connection.js";
import {
  evaluateLocalAgyRuntimeActivity,
  EXTERNAL_ACTIVE_WINDOW_MS,
} from "../src/sessions/localAgySessions.js";
import {
  normalizeExternalActivity,
  withExternalActivity,
} from "../src/sessions/ownershipEvidence.js";
import {
  enrichNativeSessionWithPaseo,
  PASEO_RUNNING_STALE_MS,
} from "../src/sessions/paseoMerge.js";
import { listSessions } from "../src/sessions/read.js";
import type { SessionSummary } from "../src/sessions/types.js";

function session(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "thread-349",
    title: "Ownership fixture",
    cwd: null,
    nativeProjectId: null,
    projectId: null,
    source: "codex",
    updatedAt: 1_000,
    createdAt: 1_000,
    status: "idle",
    model: null,
    reasoningEffort: null,
    preview: null,
    liveOwner: null,
    ownership: "unknown",
    rolloutPath: null,
    ...overrides,
  };
}

test("#349 evidence: fresh evidence is bounded and canonical idle/error clears it", () => {
  const attached = withExternalActivity(
    session({ status: "running" }),
    {
      source: "codex-writer-lock",
      observedAt: 10_000,
      expiresAt: 25_000,
    },
    20_000,
  );
  assert.equal(attached.status, "running");
  assert.equal(attached.liveOwner, "external");
  assert.equal(attached.externalBusy, true);

  const expired = normalizeExternalActivity(attached, 25_001);
  assert.equal(expired.status, "idle");
  assert.equal(expired.liveOwner, null);
  assert.equal(expired.externalBusy, false);
  assert.equal(expired.externalActivity, null);

  const idle = normalizeExternalActivity(
    {
      ...attached,
      status: "idle",
    },
    20_000,
  );
  assert.equal(idle.liveOwner, null);
  assert.equal(idle.externalBusy, false);
  assert.equal(idle.externalActivity, null);

  const error = normalizeExternalActivity(
    {
      ...attached,
      status: "error",
    },
    20_000,
  );
  assert.equal(error.liveOwner, null);
  assert.equal(error.externalBusy, false);
});

test("#349 loaded read-only threads cannot synthesize ownership", async () => {
  const requests: string[] = [];
  const connection = {
    host: {
      id: "host-349",
      config: { name: "fixture", kind: "ssh" },
    },
    request: async (method: string) => {
      requests.push(method);
      if (method === "thread/list") {
        return {
          data: [
            {
              id: "readonly-thread",
              title: "Read only",
              status: "idle",
              updatedAt: 1_000,
            },
          ],
          nextCursor: null,
        };
      }
      throw new Error(`unexpected RPC ${method}`);
    },
  } as unknown as HostConnection;

  const result = await listSessions(connection, { limit: 10 });
  assert.deepEqual(requests, ["thread/list"]);
  assert.equal(result.sessions.length, 1);
  assert.equal(result.sessions[0]!.liveOwner, null);
  assert.equal(result.sessions[0]!.ownership, "unknown");
  assert.equal(result.sessions[0]!.externalBusy, false);
});

test("#349 Paseo and transcript evidence cannot revive a canonical idle source", () => {
  const now = 100_000;
  const paseo = {
    id: "paseo:fixture",
    agentId: "fixture",
    nativeId: "paseo:fixture",
    provider: "agy",
    paseoProvider: "antigravity",
    underlyingProvider: "agy",
    underlyingSessionId: "conversation-349",
    title: "Paseo fixture",
    cwd: null,
    nativeProjectId: null,
    projectId: null,
    source: "paseo",
    updatedAt: now - 500,
    createdAt: now - 10_000,
    status: "running",
    model: null,
    reasoningEffort: null,
    preview: null,
    liveOwner: null,
    ownership: "linked-readonly",
    rolloutPath: null,
  };
  const canonicalIdle = enrichNativeSessionWithPaseo(
    {
      id: "agy:conversation-349",
      provider: "agy",
      nativeId: "conversation-349",
      title: "Native fixture",
      cwd: null,
      updatedAt: now - 100,
      status: "idle",
      liveOwner: null,
      ownership: "native-external",
      externalBusy: false,
    },
    paseo,
    { now },
  );
  assert.equal(canonicalIdle.status, "idle");
  assert.equal(canonicalIdle.externalBusy, false);
  assert.equal(canonicalIdle.liveOwner, null);

  const stalePaseo = enrichNativeSessionWithPaseo(
    {
      id: "agy:conversation-349",
      provider: "agy",
      nativeId: "conversation-349",
      title: "Native fixture",
      cwd: null,
      updatedAt: now,
      status: "running",
      liveOwner: null,
      ownership: "native-external",
      externalBusy: false,
    },
    {
      ...paseo,
      updatedAt: now - PASEO_RUNNING_STALE_MS - 1,
    },
    { now },
  );
  assert.equal(stalePaseo.externalBusy, false);
  assert.equal(stalePaseo.liveOwner, null);

  const freshTranscript = evaluateLocalAgyRuntimeActivity({
    conversationId: "conversation-349",
    fileMtimeMs: now - 500,
    hasOpenTurn: true,
    paseoDir: path.join(os.tmpdir(), "sovrel-issue-349-empty-paseo"),
    now,
  });
  assert.equal(freshTranscript.externalBusy, true);
  assert.equal(
    freshTranscript.externalActivity?.expiresAt,
    now - 500 + EXTERNAL_ACTIVE_WINDOW_MS,
  );

  const staleTranscript = evaluateLocalAgyRuntimeActivity({
    conversationId: "conversation-349",
    fileMtimeMs: now - EXTERNAL_ACTIVE_WINDOW_MS - 1,
    hasOpenTurn: true,
    paseoDir: path.join(os.tmpdir(), "sovrel-issue-349-empty-paseo"),
    now,
  });
  assert.equal(staleTranscript.externalBusy, false);
  assert.equal(staleTranscript.liveOwner, null);
});

test("#349 context fork remains available while a running native fork is blocked", () => {
  const source = { providerId: "codex", hostId: "host-349" };
  const sameCodexTarget = { providerId: "codex", hostId: "host-349" };
  assert.equal(
    resolveConversationForkKind(source, sameCodexTarget, "auto"),
    "native",
  );
  assert.equal(
    resolveConversationForkKind(source, sameCodexTarget, "context"),
    "context",
  );
  assert.equal(runningSourceBlocksFork("native", "running"), true);
  assert.equal(runningSourceBlocksFork("context", "running"), false);
});
