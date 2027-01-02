import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function readBounded(file, limitBytes) {
  const size = fs.statSync(file).size;
  const length = Math.min(size, limitBytes);
  if (length === 0) return { text: "", overflow: false };
  const buffer = Buffer.alloc(length);
  const fd = fs.openSync(file, "r");
  try {
    const bytesRead = fs.readSync(fd, buffer, 0, length, 0);
    return {
      text: buffer.subarray(0, bytesRead).toString("utf8"),
      overflow: size > limitBytes || bytesRead > limitBytes,
    };
  } finally {
    fs.closeSync(fd);
  }
}

function overflowError(limitBytes) {
  const error = new Error(`spawnSync output exceeded maxBuffer ${limitBytes}`);
  error.code = "ENOBUFS";
  return error;
}

function removeTemporaryRoot(root) {
  const resolvedRoot = fs.realpathSync(root);
  const resolvedBase = fs.realpathSync(os.tmpdir());
  if (!resolvedRoot.startsWith(`${resolvedBase}${path.sep}`)) return;
  fs.rmSync(resolvedRoot, { recursive: true, force: true });
}

/**
 * Windows OpenSSH may retain inherited output handles after it has exited.
 * Direct output to files avoids waiting on Node pipes; the caller's output
 * contract stays bounded and still has one authoritative timeout.
 */
export function spawnSyncCaptured(command, args, {
  timeoutMs = 15_000,
  maxBuffer = 256 * 1024,
  env = process.env,
  windowsHide = true,
} = {}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new RangeError("timeoutMs must be a positive safe integer");
  }
  if (!Number.isSafeInteger(maxBuffer) || maxBuffer < 1) {
    throw new RangeError("maxBuffer must be a positive safe integer");
  }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-process-capture-"));
  const stdoutPath = path.join(root, "stdout.log");
  const stderrPath = path.join(root, "stderr.log");
  let stdoutFd;
  let stderrFd;
  try {
    stdoutFd = fs.openSync(stdoutPath, "w+", 0o600);
    stderrFd = fs.openSync(stderrPath, "w+", 0o600);
    const result = spawnSync(command, args, {
      stdio: ["ignore", stdoutFd, stderrFd],
      timeout: timeoutMs,
      windowsHide,
      env,
    });
    fs.closeSync(stdoutFd);
    stdoutFd = undefined;
    fs.closeSync(stderrFd);
    stderrFd = undefined;

    const stdout = readBounded(stdoutPath, maxBuffer);
    const stderr = readBounded(stderrPath, maxBuffer);
    const overflow = stdout.overflow || stderr.overflow;
    return {
      status: overflow ? null : result.status,
      signal: result.signal,
      stdout: stdout.text,
      stderr: stderr.text,
      error: result.error ?? (overflow ? overflowError(maxBuffer) : undefined),
    };
  } finally {
    if (stdoutFd !== undefined) fs.closeSync(stdoutFd);
    if (stderrFd !== undefined) fs.closeSync(stderrFd);
    removeTemporaryRoot(root);
  }
}
