import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-issue143-"));
process.env.CODEX_HUB_DATA = path.join(tempRoot, "data");
process.env.CODEX_HUB_SECRET = "test-secret-issue-143";

const here = path.dirname(fileURLToPath(import.meta.url));
const distModule = (name: string): string =>
  pathToFileURL(path.resolve(here, "../dist", name)).href;

test("#5: normalizeStatus inspects object discriminant fields and never turns idle activeFlags into running", async () => {
  const { normalizeStatus } = await import(distModule("sessions/transcript.js"));
  assert.equal(normalizeStatus({ type: "idle", activeFlags: [] }), "idle");
  assert.equal(normalizeStatus({ type: "notLoaded", pendingApprovals: [], error: null }), "idle");
  assert.equal(normalizeStatus({ type: "completed", activeFlags: [] }), "idle");
  assert.equal(normalizeStatus({ type: "active", activeFlags: [] }), "running");
  assert.equal(
    normalizeStatus({ type: "active", activeFlags: ["waitingOnApproval"] }),
    "waiting",
  );
  assert.equal(normalizeStatus({ type: "systemError" }), "error");
  assert.equal(normalizeStatus("idle"), "idle");
  assert.equal(normalizeStatus("running"), "running");
});

test("#12 & #3: rollout scan populates per-turn and session input tokens, cache hit rate, output tokens, and tok/s", async () => {
  const { createRolloutScanState, scanRolloutInto, scanRolloutSnapshot } = await import(
    distModule("rollout.js")
  );
  const state = createRolloutScanState();
  const rollout = [
    JSON.stringify({
      timestamp: "2026-12-06T10:00:00.000Z",
      type: "session_meta",
      payload: { id: "thread-1", model: "gpt-5.3-codex" },
    }),
    JSON.stringify({
      timestamp: "2026-12-06T10:00:01.000Z",
      type: "event_msg",
      payload: { type: "task_started", turn_id: "turn-1" },
    }),
    JSON.stringify({
      timestamp: "2026-12-06T10:00:11.000Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        turn_id: "turn-1",
        info: {
          model_context_window: 272_000,
          last_token_usage: {
            input_tokens: 100_000,
            cached_input_tokens: 94_200,
            output_tokens: 600,
            total_tokens: 100_600,
          },
          total_token_usage: {
            input_tokens: 100_000,
            cached_input_tokens: 94_200,
            output_tokens: 600,
            total_tokens: 100_600,
          },
        },
      },
    }),
    JSON.stringify({
      timestamp: "2026-12-06T10:00:11.000Z",
      type: "event_msg",
      payload: { type: "task_complete", turn_id: "turn-1" },
    }),
  ].join("\n");

  scanRolloutInto(state, rollout, "host-1", "/tmp/work");
  const snap = scanRolloutSnapshot(state);
  assert.equal(snap.running, false);
  assert.equal(snap.turns.length, 1);
  const turn = snap.turns[0]!;
  assert.equal(turn.inputTokens, 100_000);
  assert.equal(turn.cachedInputTokens, 94_200);
  assert.equal(turn.cacheHitRate, 94.2);
  assert.equal(turn.outputTokens, 600);
  assert.equal(turn.tokensPerSecond, 60);

  assert.ok(snap.usage);
  assert.equal(snap.usage.used, 100_000);
  assert.equal(snap.usage.size, 272_000);
  assert.equal(snap.usage.lastInputTokens, 100_000);
  assert.equal(snap.usage.lastCachedInputTokens, 94_200);
  assert.equal(snap.usage.cacheHitRate, 94.2);
  assert.equal(snap.usage.lastOutputTokens, 600);
  assert.equal(snap.usage.lastDurationMs, 10_000);
  assert.equal(snap.usage.tokensPerSecond, 60);
});

test("#12 & #3: Claude transcript extracts per-turn tokens, cache hit rate, and speed alongside session usage", async () => {
  const { parseClaudeTranscript } = await import(distModule("claude/transcript.js"));
  const jsonl = [
    JSON.stringify({
      type: "user",
      uuid: "u-1",
      timestamp: "2026-12-06T10:00:00.000Z",
      message: { role: "user", content: "Explain cache hit rate" },
    }),
    JSON.stringify({
      type: "assistant",
      uuid: "a-1",
      timestamp: "2026-12-06T10:00:05.000Z",
      message: {
        id: "msg-1",
        role: "assistant",
        model: "claude-sonnet-4-5-20250929",
        content: [{ type: "text", text: "Cache hit rate is cached / total input." }],
        usage: {
          input_tokens: 1_000,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 9_000,
          output_tokens: 250,
        },
      },
    }),
  ].join("\n");

  const result = parseClaudeTranscript(jsonl, "claude-sess-1", Date.now(), 20);
  assert.equal(result.turns.length, 1);
  const turn = result.turns[0]!;
  assert.equal(turn.inputTokens, 10_000);
  assert.equal(turn.cachedInputTokens, 9_000);
  assert.equal(turn.cacheHitRate, 90);
  assert.equal(turn.outputTokens, 250);
  assert.equal(turn.durationMs, 5_000);
  assert.equal(turn.tokensPerSecond, 50);

  assert.ok(result.usage);
  assert.equal(result.usage.used, 10_000);
  assert.equal(result.usage.lastInputTokens, 10_000);
  assert.equal(result.usage.lastCachedInputTokens, 9_000);
  assert.equal(result.usage.cacheHitRate, 90);
  assert.equal(result.usage.lastOutputTokens, 250);
});

test("#4: POST /api/hosts/:id/sessions binds explicit local cwd without falling back to gateway dir", async () => {
  const targetDir = path.join(tempRoot, "my-real-project");
  fs.mkdirSync(targetDir, { recursive: true });
  const realTargetDir = fs.realpathSync(targetDir);

  const db = await import(distModule("db.js"));
  const auth = await import(distModule("auth.js"));
  const { sessionListRouter } = await import(distModule("routes/sessions/list.js"));
  const expressMod = await import("express");

  try {
    const user = db.createUser({
      id: "issue143-user-id",
      username: "issue143-user",
      passwordHash: "hash-placeholder",
      role: "admin",
    });
    const host = db.insertHost(user.id, "local-host-143", {
      name: "Local Test Box",
      kind: "local",
      enabled: true,
    });
    const remoteHost = db.insertHost(user.id, "remote-host-143", {
      name: "Remote SSH Box",
      kind: "ssh",
      sshTarget: "ubuntu@127.0.0.1",
      enabled: true,
    });

    const app = expressMod.default();
    app.use(expressMod.default.json());
    app.use((req, _res, next) => {
      const cookies: Record<string, string> = {};
      for (const part of String(req.headers.cookie ?? "").split(";")) {
        const idx = part.indexOf("=");
        if (idx > 0) cookies[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
      }
      (req as { cookies?: Record<string, string> }).cookies = cookies;
      next();
    });
    app.use("/api/hosts", sessionListRouter);
    const server = await new Promise<import("node:http").Server>((resolve) => {
      const srv = app.listen(0, "127.0.0.1", () => resolve(srv));
    });
    const addr = server.address() as { port: number };
    const cookie = `ch_session=${auth.createSessionToken(user.id)}`;

    try {
      // Relative / nonexistent local cwd must be rejected with 400 invalid_path instead of falling back to gateway cwd.
      const badRelative = await fetch(
        `http://127.0.0.1:${addr.port}/api/hosts/${host.id}/sessions`,
        {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ provider: "codex", cwd: "relative/not-allowed" }),
        },
      );
      assert.equal(badRelative.status, 400);
      const badBody = (await badRelative.json()) as { code?: string };
      assert.equal(badBody.code, "invalid_path");

      const badMissing = await fetch(
        `http://127.0.0.1:${addr.port}/api/hosts/${host.id}/sessions`,
        {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({
            provider: "codex",
            cwd: path.join(realTargetDir, "does-not-exist-xyz"),
          }),
        },
      );
      assert.equal(badMissing.status, 400);
      const missingBody = (await badMissing.json()) as { code?: string };
      assert.equal(missingBody.code, "invalid_path");

      // Remote host explicit cwd outside verified workspaces must return 409 path_unverified rather than dropping cwd.
      const remoteUnverified = await fetch(
        `http://127.0.0.1:${addr.port}/api/hosts/${remoteHost.id}/sessions`,
        {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ provider: "codex", cwd: "/srv/unverified-repo" }),
        },
      );
      assert.equal(remoteUnverified.status, 409);
      const remoteBody = (await remoteUnverified.json()) as { code?: string };
      assert.equal(remoteBody.code, "path_unverified");
    } finally {
      server.close();
    }
  } finally {
    db.db.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
