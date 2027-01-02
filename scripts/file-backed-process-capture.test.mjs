import assert from "node:assert/strict";
import process from "node:process";
import test from "node:test";

import { spawnSyncCaptured } from "./file-backed-process-capture.mjs";

test("file-backed process capture preserves output and exit status", () => {
  const result = spawnSyncCaptured(process.execPath, [
    "-e",
    "process.stdout.write('stdout-value'); process.stderr.write('stderr-value'); process.exit(7);",
  ], { timeoutMs: 5_000, maxBuffer: 1_024 });
  assert.equal(result.status, 7);
  assert.equal(result.signal, null);
  assert.equal(result.stdout, "stdout-value");
  assert.equal(result.stderr, "stderr-value");
  assert.equal(result.error, undefined);
});

test("file-backed process capture enforces timeout and output limits", () => {
  const timedOut = spawnSyncCaptured(process.execPath, [
    "-e",
    "setTimeout(() => {}, 5_000);",
  ], { timeoutMs: 100, maxBuffer: 1_024 });
  assert.equal(timedOut.error?.code, "ETIMEDOUT");

  const overflow = spawnSyncCaptured(process.execPath, [
    "-e",
    "process.stdout.write('x'.repeat(100));",
  ], { timeoutMs: 5_000, maxBuffer: 16 });
  assert.equal(overflow.error?.code, "ENOBUFS");
  assert.equal(overflow.stdout.length, 16);
});
