import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-issue-177-"));
const dataDir = path.join(tempRoot, "hub-data");
const brainDir = path.join(tempRoot, "agy-brain");
const paseoDir = path.join(tempRoot, "no-paseo");
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(brainDir, { recursive: true });

process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "issue-177-test-secret";
process.env.ANTIGRAVITY_BRAIN_DIR = brainDir;

const {
  discoverLocalAgySessions,
  MAX_AGY_FULL_TRANSCRIPT_BYTES,
  readAgyTranscriptLinesBounded,
  readLocalAgySessionTranscript,
  resolveAgyTranscriptCandidate,
  resolveLocalAgyTranscriptFile,
} = await import("../src/sessions/localAgySessions.js");
const { LocalAgyTranscriptTailer } = await import("../src/sessions/localAgyTail.js");
const { applyLocalAgyTranscriptLine, createLocalAgyTranscriptState } = await import(
  "../src/sessions/localAgyTranscript.js"
);

test("Issue #177 #7: prefers transcript_full.jsonl over truncated transcript.jsonl and preserves full Markdown tables", (t) => {
  t.after(() => {
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* ignore transient Windows handle release */
    }
  });

  assert.equal(MAX_AGY_FULL_TRANSCRIPT_BYTES, 24 * 1024 * 1024);

  const cid = "a5abb0c1-59a3-4834-b251-384b91fb10d5";
  const logsDir = path.join(brainDir, cid, ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });

  const fullMarkdownTable = [
    "实测对比结果如下：",
    "",
    "| 相机 / 模式 | RGB 真实物理 FOV | 深度真实物理 FOV | 结论 |",
    "| --- | --- | --- | --- |",
    "| **335L (`Default`)** | **`93.12° H × 61.27° V`** | **`81.49° H × 65.71° V`** | 基准高精度 |",
    "| **345Lg (`Wide default`)** | **`136.78° H × 70.67° V`** | **`103.55° H × 87.17° V`** | **`1280×720@15 MJPG`** 超广角 |",
  ].join("\n");

  const truncatedMarkdown = [
    "实测对比结果如下：",
    "",
    "| 相机 / 模式 | RGB 真实物理 FOV | 深度真实物理 FOV | 结论 |",
    "| --- | --- | --- | --- |",
    "| **345Lg (`Standard`)** | **`136.78° H × 70.",
    "<truncated 4300 bytes>",
    " m` | `-3.5 cm` | `+3.1 cm` |",
  ].join("\n");

  const userRow = JSON.stringify({
    step_index: 0,
    source: "USER_EXPLICIT",
    type: "USER_INPUT",
    created_at: "2026-12-07T08:00:00.000Z",
    content: "<USER_REQUEST>对比 335L 与 345Lg 物理视场角</USER_REQUEST>",
  });
  const compactAgentRow = JSON.stringify({
    step_index: 1,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    created_at: "2026-12-07T08:00:05.000Z",
    model: "gemini-3-pro",
    content: truncatedMarkdown,
  });
  const fullAgentRow = JSON.stringify({
    step_index: 1,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    created_at: "2026-12-07T08:00:05.000Z",
    model: "gemini-3-pro",
    content: fullMarkdownTable,
  });

  const compactPath = path.join(logsDir, "transcript.jsonl");
  const fullPath = path.join(logsDir, "transcript_full.jsonl");
  fs.writeFileSync(compactPath, `${userRow}\n${compactAgentRow}\n`, "utf8");
  fs.writeFileSync(fullPath, `${userRow}\n${fullAgentRow}\n`, "utf8");

  const resolved = resolveLocalAgyTranscriptFile(`agy:${cid}`, { brainDir });
  assert.equal(path.basename(resolved.filePath), "transcript_full.jsonl");

  const detail = readLocalAgySessionTranscript(`agy:${cid}`, { brainDir, paseoDir });
  assert.equal(detail.turns.length, 1);
  const agentMsg = detail.turns[0]!.items.find((item) => item.type === "agentMessage");
  assert.ok(agentMsg?.text);
  assert.doesNotMatch(agentMsg.text, /<truncated \d+ bytes>/);
  assert.match(agentMsg.text, /\*\*345Lg \(`Wide default`\)\*\*/);
  assert.match(agentMsg.text, /\*\*`1280×720@15 MJPG`\*\*/);
  assert.match(agentMsg.text, /136\.78° H × 70\.67° V/);

  // Live tailer also reads transcript_full.jsonl and preserves complete table
  const tailer = new LocalAgyTranscriptTailer({ conversationId: cid, brainDir, paseoDir });
  assert.equal(path.basename(tailer.filePath), "transcript_full.jsonl");
  const snap = tailer.initialSnapshot();
  const snapText = snap.turns[0]!.items.find((item) => item.type === "agentMessage")?.text ?? "";
  assert.doesNotMatch(snapText, /<truncated/);
  assert.match(snapText, /超广角/);

  // Fallback to transcript.jsonl when transcript_full.jsonl does not exist
  const fallbackCid = "bbbbbbbb-1111-4222-8333-444444444444";
  const fallbackLogs = path.join(brainDir, fallbackCid, ".system_generated", "logs");
  fs.mkdirSync(fallbackLogs, { recursive: true });
  const fallbackCompact = path.join(fallbackLogs, "transcript.jsonl");
  fs.writeFileSync(fallbackCompact, `${userRow}\n${compactAgentRow}\n`, "utf8");

  const fallbackFile = resolveLocalAgyTranscriptFile(fallbackCid, { brainDir });
  assert.equal(path.basename(fallbackFile.filePath), "transcript.jsonl");

  // Tailer upgrades seamlessly if transcript_full.jsonl appears later
  const upgradeTailer = new LocalAgyTranscriptTailer({
    conversationId: fallbackCid,
    brainDir,
    paseoDir,
  });
  assert.equal(path.basename(upgradeTailer.filePath), "transcript.jsonl");
  const fallbackFull = path.join(fallbackLogs, "transcript_full.jsonl");
  fs.writeFileSync(fallbackFull, `${userRow}\n${fullAgentRow}\n`, "utf8");
  const tick = upgradeTailer.poll();
  assert.ok(tick);
  assert.equal(tick.reset, true);
  assert.equal(path.basename(upgradeTailer.filePath), "transcript_full.jsonl");
  const upgradedAgent = tick.snapshot.turns[0]!.items.find((item) => item.type === "agentMessage");
  assert.doesNotMatch(upgradedAgent?.text ?? "", /<truncated/);
  assert.match(upgradedAgent?.text ?? "", /136\.78° H × 70\.67° V/);

  // Discovery still works even if ONLY transcript_full.jsonl is present
  const onlyFullCid = "cccccccc-1111-4222-8333-555555555555";
  const onlyFullLogs = path.join(brainDir, onlyFullCid, ".system_generated", "logs");
  fs.mkdirSync(onlyFullLogs, { recursive: true });
  fs.writeFileSync(path.join(onlyFullLogs, "transcript_full.jsonl"), `${userRow}\n${fullAgentRow}\n`, "utf8");
  const discovered = discoverLocalAgySessions({ brainDir, paseoDir });
  assert.ok(discovered.some((s) => s.conversationId === onlyFullCid));

  // Array-of-parts content & CRLF newlines keep table rows intact (never merged on one line)
  const state = createLocalAgyTranscriptState("part-test");
  applyLocalAgyTranscriptLine(
    state,
    JSON.stringify({
      step_index: 0,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-07T08:05:00.000Z",
      content: [
        { text: "Summary:\r\n| A | B |" },
        { text: "| --- | --- |\r\n| 1 | 2 |" },
      ],
    }),
  );
  const partText = state.turns[0]?.items[0]?.text ?? "";
  assert.equal(partText.split("\n").length, 4);

  // Bounded streaming reader handles files larger than maxBytes without throwing or corrupting tail lines
  const largeFile = path.join(tempRoot, "large-full.jsonl");
  const padRow = JSON.stringify({
    step_index: 0,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    content: "x".repeat(4000),
  });
  const bigLines = Array.from({ length: 80 }, (_, idx) =>
    idx === 79 ? fullAgentRow : padRow,
  ).join("\n") + "\n";
  fs.writeFileSync(largeFile, bigLines, "utf8");
  const stat = fs.statSync(largeFile);
  const parsedRows: string[] = [];
  readAgyTranscriptLinesBounded(
    largeFile,
    stat.size,
    (line) => {
      if (line.trim()) parsedRows.push(line);
    },
    128 * 1024,
  );
  assert.ok(parsedRows.length > 0 && parsedRows.length < 80);
  const lastJson = JSON.parse(parsedRows.at(-1)!) as { content?: string };
  assert.equal(lastJson.content, fullMarkdownTable);

  // Symlinked transcript_full.jsonl pointing outside brainRoot is rejected cleanly
  const symCid = "dddddddd-1111-4222-8333-666666666666";
  const symLogs = path.join(brainDir, symCid, ".system_generated", "logs");
  fs.mkdirSync(symLogs, { recursive: true });
  const outsideFile = path.join(tempRoot, "outside-secret.jsonl");
  fs.writeFileSync(outsideFile, `${userRow}\n`, "utf8");
  try {
    fs.symlinkSync(outsideFile, path.join(symLogs, "transcript_full.jsonl"));
    const brainRootReal = fs.realpathSync(brainDir);
    assert.equal(resolveAgyTranscriptCandidate(symLogs, brainRootReal), null);
  } catch {
    // Skip symlink assertion on Windows hosts without symlink privilege
  }
});
