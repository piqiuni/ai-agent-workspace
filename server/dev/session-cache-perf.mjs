// Tier-1 perf harness for the rollout incremental cache. It uses a local
// synthetic rollout so the measurement is deterministic and does not need a
// remote Host or real credentials.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const repo = path.resolve(import.meta.dirname, "..", "..");
const dist = (name) => pathToFileURL(path.join(repo, "server", "dist", name)).href;
const { readSession } = await import(dist("sessions.js"));
const { rolloutCacheStats, clearRolloutCache } = await import(dist("rolloutCache.js"));
const { scanRollout, readRolloutWindow } = await import(dist("rollout.js"));

const TURNS = Math.max(100, Number(process.env.PERF_TURNS || 4_000));
const ITEMS_PER_TURN = Math.max(1, Number(process.env.PERF_ITEMS || 6));
const TICKS = Math.max(1, Number(process.env.PERF_TICKS || 24)); // 24 x 2.5s = 60s
const TEXT = "synthetic rollout payload ".repeat(28);

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "session-cache-perf-"));
const file = path.join(temp, "rollout.jsonl");

function iso(offsetMs) {
  return new Date(1_800_000_000_000 + offsetMs).toISOString();
}

function turnLines(turnIndex) {
  const turnId = `turn-${turnIndex}`;
  const lines = [
    JSON.stringify({
      timestamp: iso(turnIndex * 1_000),
      type: "event_msg",
      ordinal: turnIndex * 100,
      payload: { type: "task_started", turn_id: turnId },
    }),
  ];
  for (let item = 0; item < ITEMS_PER_TURN; item += 1) {
    lines.push(
      JSON.stringify({
        timestamp: iso(turnIndex * 1_000 + item),
        type: "response_item",
        ordinal: turnIndex * 100 + item + 1,
        payload: {
          type: "message",
          turn_id: turnId,
          id: `${turnId}-item-${item}`,
          role: item % 2 === 0 ? "user" : "assistant",
          content: [{ type: "input_text", text: TEXT }],
        },
      }),
    );
  }
  if (turnIndex < TURNS - 1) {
    lines.push(
      JSON.stringify({
        timestamp: iso(turnIndex * 1_000 + ITEMS_PER_TURN),
        type: "event_msg",
        ordinal: turnIndex * 100 + 99,
        payload: { type: "task_complete", turn_id: turnId },
      }),
    );
  }
  return lines;
}

fs.writeFileSync(file, turnLines(0).concat(...Array.from({ length: TURNS - 1 }, (_, index) => turnLines(index + 1))).join("\n") + "\n");
const bytes = fs.statSync(file).size;

const summary = {
  id: "perf-thread",
  title: "Perf fixture",
  cwd: "/repo",
  nativeProjectId: null,
  projectId: null,
  source: null,
  updatedAt: Date.now(),
  createdAt: Date.now() - 60_000,
  status: "idle",
  model: "fixture",
  reasoningEffort: null,
  preview: null,
  liveOwner: null,
  ownership: "unknown",
  rolloutPath: file,
};

const host = {
  host: { id: "perf-host", config: { name: "perf", kind: "local", codexHome: temp } },
  async request() {
    throw new Error("perf fixture has no app-server");
  },
};

function cpuMs() {
  const usage = process.cpuUsage();
  return (usage.user + usage.system) / 1_000;
}

async function runCached(label, ticks, appendEachTick) {
  clearRolloutCache();
  const before = rolloutCacheStats();
  const cpuBefore = cpuMs();
  const wallBefore = Date.now();
  for (let tick = 0; tick < ticks; tick += 1) {
    if (appendEachTick) {
      fs.appendFileSync(
        file,
        JSON.stringify({
          timestamp: iso(10_000_000 + tick),
          type: "response_item",
          ordinal: 10_000_000 + tick,
          payload: {
            type: "message",
            turn_id: `turn-${TURNS - 1}`,
            id: `delta-${tick}`,
            role: "assistant",
            content: [{ type: "input_text", text: `delta ${tick}` }],
          },
        }) + "\n",
      );
    }
    await readSession(host, "perf-host", "perf-thread", {
      turns: 20,
      live: true,
      fresh: true,
      session: summary,
    });
  }
  const after = rolloutCacheStats();
  const result = {
    label,
    ticks,
    reads: after.reads - before.reads,
    parses: after.parses - before.parses,
    fullParses: after.fullParses - before.fullParses,
    appendParses: after.appendParses - before.appendParses,
    bytesRead: after.bytesRead - before.bytesRead,
    cacheEntries: after.entries,
    cpuMs: Math.round((cpuMs() - cpuBefore) * 10) / 10,
    wallMs: Date.now() - wallBefore,
  };
  console.log(JSON.stringify(result));
  return result;
}

async function runLegacyBaseline(ticks) {
  const config = { name: "perf", kind: "local", codexHome: temp };
  const cpuBefore = cpuMs();
  const wallBefore = Date.now();
  for (let tick = 0; tick < ticks; tick += 1) {
    const text = await readRolloutWindow(config, file, 4);
    scanRollout(text, "perf-host", "/repo");
  }
  const result = {
    label: "legacy-window-reparse",
    ticks,
    reads: ticks,
    parses: ticks,
    cpuMs: Math.round((cpuMs() - cpuBefore) * 10) / 10,
    wallMs: Date.now() - wallBefore,
  };
  console.log(JSON.stringify(result));
  return result;
}

try {
  console.log(
    JSON.stringify({ syntheticRolloutBytes: bytes, turns: TURNS, itemsPerTurn: ITEMS_PER_TURN }),
  );
  const settled = await runCached("settled", TICKS, false);
  const running = await runCached("running-append", TICKS, true);
  const legacy = await runLegacyBaseline(Math.min(TICKS, 8));
  const memory = process.memoryUsage();
  console.log(
    JSON.stringify({
      legacyPerTickCpuMs: Math.round((legacy.cpuMs / legacy.ticks) * 10) / 10,
      runningPerTickCpuMs: Math.round((running.cpuMs / running.ticks) * 10) / 10,
      settledPerTickCpuMs: Math.round((settled.cpuMs / settled.ticks) * 10) / 10,
      rssMb: Math.round(memory.rss / 1024 / 1024),
      heapUsedMb: Math.round(memory.heapUsed / 1024 / 1024),
    }),
  );
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
