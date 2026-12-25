import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import {
  extractCleanSessionTitleText,
  sanitizeTitleOrNull,
  stripInternalXmlWrappers,
} from "../src/sessions/titleSanitize.js";
import {
  buildLocalAgyReadResult,
  cleanAgyUserText,
  createLocalAgyTranscriptState,
  extractAgyTitleFromText,
} from "../src/sessions/localAgyTranscript.js";
import {
  chooseMergedSessionTitle,
  isMeaningfulPaseoTitle,
} from "../src/sessions/paseoMerge.js";
import {
  cleanCodexTitleCandidate,
  parseCodexRolloutUsageText,
} from "../src/usage/collectorCodex.js";
import { REMOTE_USAGE_SYNC_SCRIPT } from "../src/usage/remoteScript.js";
import { mapThread } from "../src/sessions/transcript.js";

test("titleSanitize strips paired and unclosed internal XML wrappers", () => {
  assert.equal(
    stripInternalXmlWrappers("<chat-history-summary>old stuff</chat-history-summary>\nFix bug"),
    "Fix bug",
  );
  assert.equal(
    stripInternalXmlWrappers("<chat-history-summary>unclosed compacted summary"),
    "",
  );
  assert.equal(
    stripInternalXmlWrappers("<CONTEXT_SUMMARY>old</CONTEXT_SUMMARY><ADDITIONAL_METADATA>now</ADDITIONAL_METADATA>\nShip fix"),
    "Ship fix",
  );
  assert.equal(
    stripInternalXmlWrappers("<SYSTEM_MESSAGE>board message #5"),
    "",
  );
  assert.equal(
    stripInternalXmlWrappers("<chat-history-summary>unclosed\n<USER_REQUEST>Keep user prompt</USER_REQUEST>"),
    "Keep user prompt",
  );
  assert.equal(
    extractCleanSessionTitleText("<chat-history-summary>only summary"),
    null,
  );
  assert.equal(
    sanitizeTitleOrNull("<CONTEXT_SUMMARY>old</CONTEXT_SUMMARY>  Hello   world "),
    "Hello world",
  );
});

test("AGY transcript helpers sanitize XML tags in titles and dbMeta fallback", () => {
  assert.equal(
    cleanAgyUserText("<chat-history-summary>sum</chat-history-summary>\nReal prompt"),
    "Real prompt",
  );
  assert.equal(
    extractAgyTitleFromText("<chat-history-summary>truncated"),
    null,
  );
  assert.equal(
    extractAgyTitleFromText("<ADDITIONAL_METADATA>ts</ADDITIONAL_METADATA>\nDebug sidebar"),
    "Debug sidebar",
  );

  const state = createLocalAgyTranscriptState("abcdef1234567890", {
    conversationId: "abcdef1234567890",
    title: "<chat-history-summary>compacted history from sqlite",
    preview: "",
    cwd: null,
    parentConversationId: null,
    archived: false,
  });
  const result = buildLocalAgyReadResult(state, { mtimeMs: 1_000, size: 100 });
  assert.equal(result.session.title, "AGY · abcdef12");
});

test("Codex usage title extraction skips XML wrappers and unclosed tags", () => {
  assert.equal(
    cleanCodexTitleCandidate("<chat-history-summary>truncated summary"),
    null,
  );
  assert.equal(
    cleanCodexTitleCandidate("<chat-history-summary>old</chat-history-summary>\nAdd retry logic"),
    "Add retry logic",
  );
  assert.equal(
    cleanCodexTitleCandidate("<CONTEXT_SUMMARY>abc"),
    null,
  );
  assert.equal(
    cleanCodexTitleCandidate("<ADDITIONAL_METADATA>time</ADDITIONAL_METADATA>\n<USER_REQUEST>Polish UI</USER_REQUEST>"),
    "Polish UI",
  );

  const rollout = [
    JSON.stringify({
      type: "session_meta",
      payload: {
        id: "sess-xml-1",
        title: "<chat-history-summary>truncated",
        cwd: "/srv/demo",
      },
    }),
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: "<CONTEXT_SUMMARY>internal</CONTEXT_SUMMARY>\nFix XML title leak",
      },
    }),
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "token_count",
        info: { total_token_usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } },
      },
    }),
  ].join("\n");
  const parsed = parseCodexRolloutUsageText(rollout, rollout, "sess-xml-1", 10_000);
  assert.equal(parsed?.title, "Fix XML title leak");
});

test("Paseo title helpers and transcript mapThread reject raw XML wrapper titles", () => {
  assert.equal(isMeaningfulPaseoTitle("<chat-history-summary>truncated"), false);
  assert.equal(isMeaningfulPaseoTitle("<SYSTEM_MESSAGE>internal"), false);
  assert.equal(isMeaningfulPaseoTitle("Refactor rail"), true);
  assert.equal(
    chooseMergedSessionTitle(
      "<chat-history-summary>truncated",
      "Real Paseo title",
      "<CONTEXT_SUMMARY>bad saved",
    ),
    "Real Paseo title",
  );
  assert.equal(
    chooseMergedSessionTitle("<chat-history-summary>bad", "<SYSTEM_MESSAGE>bad"),
    "Untitled session",
  );

  const mapped = mapThread({
    id: "t-1",
    name: "<chat-history-summary>truncated",
    preview: "<CONTEXT_SUMMARY>old</CONTEXT_SUMMARY>\nClean thread title",
  });
  assert.equal(mapped.title, "Clean thread title");
});

test("remote usage Python script clip_title strips internal XML wrappers", (context) => {
  const probe = `
ns = {}
exec(compile(${JSON.stringify(REMOTE_USAGE_SYNC_SCRIPT.split("if __name__")[0])}, "remoteScript.py", "exec"), ns)
clip = ns["clip_title"]
import json
print(json.dumps({
  "paired": clip("<chat-history-summary>old</chat-history-summary>\\nFix bug"),
  "unclosed": clip("<chat-history-summary>truncated"),
  "ctx": clip("<CONTEXT_SUMMARY>internal"),
  "sys": clip("<SYSTEM_MESSAGE>internal</SYSTEM_MESSAGE>\\nHello"),
  "meta": clip("<ADDITIONAL_METADATA>now</ADDITIONAL_METADATA>\\nShip"),
  "ur": clip("<chat-history-summary>unclosed\\n<USER_REQUEST>Keep</USER_REQUEST>"),
}))
`;
  let res = spawnSync("python3", ["-c", probe], { encoding: "utf8" });
  if (res.error || res.status !== 0) {
    res = spawnSync("python", ["-c", probe], { encoding: "utf8" });
  }
  if (res.error || res.status !== 0) {
    context.skip("Python runtime unavailable");
    return;
  }
  const out = JSON.parse(res.stdout.trim()) as Record<string, string>;
  assert.deepEqual(out, {
    paired: "Fix bug",
    unclosed: "",
    ctx: "",
    sys: "Hello",
    meta: "Ship",
    ur: "Keep",
  });
});
