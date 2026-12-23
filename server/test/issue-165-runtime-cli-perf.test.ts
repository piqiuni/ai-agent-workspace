import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { GIT_TIMEOUT_MS } from "../src/git/inspector.js";
import {
  buildLocalAgyResumeCommand,
  MAX_INLINE_PRINT_PROMPT_CHARS,
} from "../src/providers/agy/localResume.js";
import { readRolloutWindow } from "../src/rollout.js";
import { clearRolloutCache, loadRollout, rolloutCacheStats } from "../src/rolloutCache.js";
import {
  isBenignCliMissingDiscoveryFailure,
  runSingleFlightDiscovery,
} from "../src/routes/conversationDiscoveryHelpers.js";
import type { HostConnection } from "../src/rpc/host-connection.js";
import { readLocalAgySessionTranscript } from "../src/sessions/localAgySessions.js";
import type { HostConfig } from "../src/db.js";

const LOCAL_HOST_CONFIG: HostConfig = {
  name: "Local Test",
  kind: "local",
  enabled: true,
};

test("Issue #165/#13 AGY resume places all flags before --print=<prompt> and switches long/cmd prompts to stream-json stdin", () => {
  const cid = "00000000-0000-0000-0000-000000000000";
  const shortSpec = buildLocalAgyResumeCommand({
    hostConfig: LOCAL_HOST_CONFIG,
    conversationId: cid,
    prompt: "fix --output-format handling",
    model: "gemini-4-neon",
    effort: "high",
    mode: "auto",
    binaryOverride: "agy",
  });

  assert.equal(shortSpec.deliveryMode, "arg");
  assert.equal(shortSpec.stdinPayload, null);
  assert.equal(shortSpec.args.includes("--print"), false, "bare --print must never be emitted");
  assert.deepEqual(shortSpec.args, [
    "--output-format=stream-json",
    `--resume=${cid}`,
    "--model=gemini-4-neon",
    "--effort=high",
    "--mode=auto",
    "--print=fix --output-format handling",
  ]);

  // Long prompt exceeding inline threshold switches to --input-format=stream-json over stdin
  const hugePrompt = "X".repeat(MAX_INLINE_PRINT_PROMPT_CHARS + 500);
  const longSpec = buildLocalAgyResumeCommand({
    hostConfig: LOCAL_HOST_CONFIG,
    conversationId: cid,
    prompt: hugePrompt,
    binaryOverride: "agy",
  });
  assert.equal(longSpec.deliveryMode, "stream-json");
  assert.deepEqual(longSpec.args, [
    "--output-format=stream-json",
    `--resume=${cid}`,
    "--input-format=stream-json",
  ]);
  assert.deepEqual(JSON.parse(longSpec.stdinPayload ?? "{}"), {
    event: "user",
    message: { content: hugePrompt },
  });

  // Real local agy CLI smoke check (isolated with non-existent UUID; never touches real conversations)
  const probe = spawnSync("agy", ["--version"], { encoding: "utf8", windowsHide: true });
  if (probe.status === 0) {
    const inlineRun = spawnSync("agy", shortSpec.args.filter((a) => !a.startsWith("--model=")), {
      encoding: "utf8",
      windowsHide: true,
      timeout: 8_000,
    });
    const combinedInline = `${inlineRun.stdout ?? ""}\n${inlineRun.stderr ?? ""}`;
    assert.doesNotMatch(combinedInline, /--print took/i);
    assert.match(combinedInline, /conversation .* not found/i);

    const streamRun = spawnSync("agy", longSpec.args, {
      input: longSpec.stdinPayload ?? "",
      encoding: "utf8",
      windowsHide: true,
      timeout: 8_000,
    });
    const combinedStream = `${streamRun.stdout ?? ""}\n${streamRun.stderr ?? ""}`;
    assert.doesNotMatch(combinedStream, /--print took/i);
    assert.match(combinedStream, /conversation .* not found/i);
  }
});

test("Issue #165/#12 suppresses SSH cli-missing discovery errors while preserving genuine connectivity failures", async () => {
  assert.equal(
    isBenignCliMissingDiscoveryFailure({
      hostKind: "ssh",
      provider: "codex",
      error: new Error("codex app-server exited (code=127): sh: codex: command not found"),
      connectionStatus: "offline",
      connectionErrorKind: "cli-missing",
    }),
    true,
  );

  // During reconnect backoff, raw error may say "Host is offline", while connectionErrorKind/probe remembers cli-missing
  assert.equal(
    isBenignCliMissingDiscoveryFailure({
      hostKind: "ssh",
      provider: "codex",
      error: new Error("Host is offline"),
      connectionStatus: "offline",
      connectionErrorKind: "cli-missing",
    }),
    true,
  );
  assert.equal(
    isBenignCliMissingDiscoveryFailure({
      hostKind: "ssh",
      provider: "codex",
      error: new Error("Host is not connected"),
      connectionStatus: "offline",
      probeAvailability: "missing",
    }),
    true,
  );

  // Genuine network/auth/timeout/host-key failures must NOT be suppressed
  assert.equal(
    isBenignCliMissingDiscoveryFailure({
      hostKind: "ssh",
      provider: "codex",
      error: new Error("Session discovery timed out"),
      connectionStatus: "offline",
      connectionErrorKind: "cli-missing",
    }),
    false,
  );
  assert.equal(
    isBenignCliMissingDiscoveryFailure({
      hostKind: "ssh",
      provider: "codex",
      error: new Error("Permission denied (publickey)"),
      connectionStatus: "auth-required",
      connectionErrorKind: "auth-required",
    }),
    false,
  );
  assert.equal(
    isBenignCliMissingDiscoveryFailure({
      hostKind: "ssh",
      provider: "codex",
      error: new Error("ssh connect ECONNREFUSED"),
      connectionStatus: "offline",
      connectionErrorKind: "unreachable",
    }),
    false,
  );

  // Single-flight deduplication coalesces concurrent identical discovery calls
  let calls = 0;
  const loader = async () => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 25));
    return { ok: true, calls };
  };
  const results = await Promise.all([
    runSingleFlightDiscovery("same-key", loader),
    runSingleFlightDiscovery("same-key", loader),
    runSingleFlightDiscovery("same-key", loader),
  ]);
  assert.equal(calls, 1);
  assert.equal(results.length, 3);

  let signalCalls = 0;
  let releaseShared!: () => void;
  const signalLoader = async (signal: AbortSignal) => {
    signalCalls += 1;
    await new Promise<void>((resolve, reject) => {
      releaseShared = resolve;
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    return { ok: true };
  };
  const firstAbort = new AbortController();
  const secondAbort = new AbortController();
  const firstWaiter = runSingleFlightDiscovery(
    "signal-key",
    signalLoader,
    firstAbort.signal,
  );
  const secondWaiter = runSingleFlightDiscovery(
    "signal-key",
    signalLoader,
    secondAbort.signal,
  );
  firstAbort.abort(new Error("first subscriber cancelled"));
  await assert.rejects(firstWaiter, /first subscriber cancelled/);
  assert.equal(signalCalls, 1);
  releaseShared();
  assert.deepEqual(await secondWaiter, { ok: true });

  let sharedAborted = false;
  const allAbort = new AbortController();
  const cancelled = runSingleFlightDiscovery(
    "all-abort-key",
    (signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          sharedAborted = true;
          reject(signal.reason);
        }, { once: true });
      }),
    allAbort.signal,
  );
  allAbort.abort(new Error("all subscribers cancelled"));
  await assert.rejects(cancelled, /all subscribers cancelled/);
  assert.equal(sharedAborted, true);
});

test("Issue #165/#3 bounds local rollout reads, deduplicates concurrent loadRollout, caches 650-step AGY transcript, and enforces 8s git timeout", async () => {
  assert.equal(GIT_TIMEOUT_MS, 8_000);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "issue-165-perf-"));
  try {
    // 1. Async bounded readRolloutWindow + single-flight loadRollout
    const rolloutPath = path.join(tmpDir, "rollout.jsonl");
    const lines: string[] = [];
    for (let i = 0; i < 40; i += 1) {
      const turnId = `turn-${i + 1}`;
      lines.push(
        JSON.stringify({
          timestamp: new Date(1_700_000_000_000 + i * 1000).toISOString(),
          ordinal: i * 3 + 1,
          type: "event_msg",
          payload: { type: "task_started", turn_id: turnId },
        }),
      );
      lines.push(
        JSON.stringify({
          timestamp: new Date(1_700_000_000_000 + i * 1000 + 200).toISOString(),
          ordinal: i * 3 + 2,
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            id: `msg-${i + 1}`,
            turn_id: turnId,
            content: [{ type: "output_text", text: `Reply #${i + 1}` }],
          },
        }),
      );
      lines.push(
        JSON.stringify({
          timestamp: new Date(1_700_000_000_000 + i * 1000 + 500).toISOString(),
          ordinal: i * 3 + 3,
          type: "event_msg",
          payload: { type: "task_complete", turn_id: turnId },
        }),
      );
    }
    fs.writeFileSync(rolloutPath, `${lines.join("\n")}\n`, "utf8");

    const windowText = await readRolloutWindow(LOCAL_HOST_CONFIG, rolloutPath, 5);
    assert.ok(windowText.includes('"turn_id":"turn-40"'));
    assert.ok(windowText.includes('"turn_id":"turn-36"'));
    assert.equal(windowText.includes('"turn_id":"turn-1"'), false);

    clearRolloutCache("host-perf");
    const fakeConn = {
      host: { id: "host-perf", config: LOCAL_HOST_CONFIG },
    } as unknown as HostConnection;
    const before = rolloutCacheStats().fullParses;
    const [r1, r2, r3] = await Promise.all([
      loadRollout(fakeConn, "host-perf", "thread-perf", rolloutPath, { turns: 10 }),
      loadRollout(fakeConn, "host-perf", "thread-perf", rolloutPath, { turns: 10 }),
      loadRollout(fakeConn, "host-perf", "thread-perf", rolloutPath, { turns: 10 }),
    ]);
    assert.equal(rolloutCacheStats().fullParses - before, 1, "concurrent loadRollout must coalesce");
    assert.equal(r1.turns.length, 10);
    assert.equal(r2.turns.length, 10);
    assert.equal(r3.turns.length, 10);

    // 2. 650-step local AGY conversation parses cleanly and returns bounded recent turns
    const brainDir = path.join(tmpDir, "brain");
    const cid = "1111aaaa-2222-4333-8444-555566667777";
    const logDir = path.join(brainDir, cid, ".system_generated", "logs");
    fs.mkdirSync(logDir, { recursive: true });
    const agyLines: string[] = [];
    const baseMs = Date.now() - 120_000;
    for (let s = 0; s < 650; s += 1) {
      if (s % 2 === 0) {
        agyLines.push(
          JSON.stringify({
            step_index: s,
            source: "USER_EXPLICIT",
            type: "USER_INPUT",
            created_at: new Date(baseMs + s * 10).toISOString(),
            content: `<USER_REQUEST>step ${s}</USER_REQUEST>`,
          }),
        );
      } else {
        agyLines.push(
          JSON.stringify({
            step_index: s,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            created_at: new Date(baseMs + s * 10).toISOString(),
            content: `answer ${s}`,
          }),
        );
      }
    }
    fs.writeFileSync(path.join(logDir, "transcript.jsonl"), `${agyLines.join("\n")}\n`, "utf8");

    const firstRead = readLocalAgySessionTranscript(cid, {
      brainDir,
      paseoDir: path.join(tmpDir, "no-paseo"),
      turns: 40,
    });
    assert.equal(firstRead.session.numSteps, 650);
    assert.equal(firstRead.turns.length, 40);
    const secondRead = readLocalAgySessionTranscript(cid, {
      brainDir,
      paseoDir: path.join(tmpDir, "no-paseo"),
      turns: 40,
    });
    assert.equal(secondRead.turns.length, 40);
  } finally {
    clearRolloutCache("host-perf");
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
