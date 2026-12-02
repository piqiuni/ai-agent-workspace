import assert from "node:assert/strict";
import test from "node:test";

import {
  WORKER_RESULT_VERSION,
  parseWorkerResult,
  renderWorkerResult,
  type WorkerResultDocument,
} from "../src/delegationWorkerResult.js";

function summaryLines(count: number): string {
  return Array.from({ length: count }, (_, index) => `- fixture detail ${index + 1}`).join(
    "\n",
  );
}

const baseDocument: WorkerResultDocument = {
  version: WORKER_RESULT_VERSION,
  status: "succeeded",
  changedFiles: ["src/example.ts"],
  commands: ["npm test"],
  tests: ["node --test server/test/delegation-worker-result.test.ts"],
  failureReason: null,
  tokensUsed: 1234,
  summary: summaryLines(40),
};

const goldenSummary = `${Array.from(
  { length: 29 },
  (_, index) => `- fixture detail ${index + 1}`,
).join("\n")}\n[truncated]`;

const golden = `worker-result-v1
status: succeeded
changed_files: ["src/example.ts"]
commands: ["npm test"]
tests: ["node --test server/test/delegation-worker-result.test.ts"]
failure_reason: null
tokens_used: 1234
summary:
${goldenSummary}`;

test("worker-result-v1 golden string round-trips a bounded summary", () => {
  const rendered = renderWorkerResult(baseDocument);
  assert.equal(rendered, golden);
  assert.ok(rendered.endsWith("\n[truncated]"));
  const renderedSummary = rendered.split("summary:\n")[1]!;
  assert.ok(renderedSummary.split("\n").length <= 30);
  assert.ok(Buffer.byteLength(renderedSummary, "utf8") <= 4096);

  const parsed = parseWorkerResult(golden);
  assert.deepEqual(parsed, { ...baseDocument, summary: goldenSummary });
});

test("worker result parser rejects malformed versions, statuses, tokens, and fields", () => {
  const simple = renderWorkerResult({
    ...baseDocument,
    changedFiles: [],
    commands: [],
    tests: [],
    tokensUsed: 0,
    summary: "ok",
  });

  assert.equal(
    parseWorkerResult(simple.replace(WORKER_RESULT_VERSION, "worker-result-v2")),
    null,
  );
  assert.equal(parseWorkerResult(simple.replace("status: succeeded", "status: running")), null);
  assert.equal(parseWorkerResult(simple.replace("tokens_used: 0", "tokens_used: 1.5")), null);
  assert.equal(parseWorkerResult(simple.replace("tokens_used: 0", "tokens_used: -1")), null);
  assert.equal(parseWorkerResult(simple.replace("tokens_used: 0", 'tokens_used: "12"')), null);
  assert.equal(
    parseWorkerResult(simple.replace("changed_files: []", 'changed_files: "src/example.ts"')),
    null,
  );
});

test("worker result parser rejects summaries over its line or byte bounds", () => {
  const simple = renderWorkerResult({
    ...baseDocument,
    changedFiles: [],
    commands: [],
    tests: [],
    tokensUsed: 0,
    summary: "ok",
  });

  const tooManyLines = simple.replace("summary:\nok", `summary:\n${summaryLines(31)}`);
  assert.equal(parseWorkerResult(tooManyLines), null);

  const oversized = simple.replace("summary:\nok", `summary:\n${"x".repeat(4097)}`);
  assert.equal(parseWorkerResult(oversized), null);
});

test("null token usage round-trips as null", () => {
  const document: WorkerResultDocument = {
    version: WORKER_RESULT_VERSION,
    status: "outcome_unknown",
    changedFiles: [],
    commands: [],
    tests: [],
    failureReason: "worker output was unavailable",
    tokensUsed: null,
    summary: null,
  };
  const rendered = renderWorkerResult(document);
  assert.match(rendered, /^tokens_used: null$/m);

  const parsed = parseWorkerResult(rendered);
  assert.equal(parsed?.tokensUsed, null);
  assert.equal(parsed?.summary, null);
});
