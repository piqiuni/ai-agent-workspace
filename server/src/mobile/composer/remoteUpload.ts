import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createReadStream } from "node:fs";
import type { HostRow } from "../../db.js";
import { ensureHostEnabled } from "../../hostDisabled.js";
import { wrapRemoteShellCommand } from "../../rpc/remotePathBootstrap.js";
import { remoteCommand, sshArgs } from "../../rpc/ssh.js";

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_STDOUT_LIMIT_BYTES = 8 * 1024;
const DEFAULT_STDERR_LIMIT_BYTES = 8 * 1024;
const REMOTE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/;

export interface RemoteUploadResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly aborted: boolean;
}

export interface RemoteUploadOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly stdoutLimitBytes?: number;
  readonly stderrLimitBytes?: number;
  readonly spawnFn?: typeof spawn;
}

export async function uploadRemoteFile(input: {
  readonly host: HostRow;
  readonly remoteName: string;
  readonly filePath: string;
  readonly sizeBytes: number;
  readonly options?: RemoteUploadOptions;
}): Promise<RemoteUploadResult> {
  const config = input.host.config;
  if (config.kind !== "ssh") {
    throw new Error("remote upload requires an ssh host");
  }
  ensureHostEnabled(config);
  if (!REMOTE_NAME_PATTERN.test(input.remoteName)) {
    throw new Error("invalid remote upload name");
  }
  if (!Number.isSafeInteger(input.sizeBytes) || input.sizeBytes < 1) {
    throw new Error("invalid remote upload size");
  }
  const options = input.options ?? {};
  if (options.signal?.aborted) {
    return {
      ok: false,
      stdout: "",
      stderr: "remote upload cancelled",
      timedOut: false,
      aborted: true,
    };
  }
  const timeoutMs = boundedPositive(options.timeoutMs, DEFAULT_TIMEOUT_MS);
  const stdoutLimit = boundedPositive(
    options.stdoutLimitBytes,
    DEFAULT_STDOUT_LIMIT_BYTES,
  );
  const stderrLimit = boundedPositive(
    options.stderrLimitBytes,
    DEFAULT_STDERR_LIMIT_BYTES,
  );
  const remotePath = `$HOME/.codex-hub-uploads/${input.remoteName}`;
  const script =
    `mkdir -p "$HOME/.codex-hub-uploads" && cat > "${remotePath}" ` +
    `&& chmod 600 "${remotePath}" && printf '%s' "${remotePath}"`;
  const command = wrapRemoteShellCommand(
    remoteCommand(config, ["sh", "-c", script]),
  );

  return new Promise<RemoteUploadResult>((resolve) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = (options.spawnFn ?? spawn)("ssh", [...sshArgs(config), command], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env: process.env,
      }) as ChildProcessWithoutNullStreams;
    } catch (error) {
      resolve({
        ok: false,
        stdout: "",
        stderr: error instanceof Error ? error.message : "remote upload failed",
        timedOut: false,
        aborted: false,
      });
      return;
    }
    const stream = createReadStream(input.filePath, { highWaterMark: 64 * 1024 });
    let stdout = "";
    let stderr = "";
    let receivedBytes = 0;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
      finish(null, new Error("remote upload timed out"));
    }, timeoutMs);
    timer.unref?.();

    const onAbort = (): void => {
      aborted = true;
      stop();
      finish(null, new Error("remote upload cancelled"));
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const stop = (): void => {
      stream.destroy();
      try {
        child.stdin.destroy();
      } catch {
        // stdin may already be closed
      }
      try {
        child.kill();
      } catch {
        // process may already have exited
      }
    };

    const finish = (code: number | null, error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      stream.destroy();
      resolve({
        ok: !error && !timedOut && !aborted && code === 0,
        stdout,
        stderr: error
          ? stderr
            ? `${stderr}\n${error.message}`.slice(0, stderrLimit)
            : error.message.slice(0, stderrLimit)
          : stderr,
        timedOut,
        aborted,
      });
    };

    child.stdout.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const bytes = Buffer.from(chunk);
      if (stdout.length + bytes.byteLength > stdoutLimit) {
        stop();
        finish(null, new Error("remote upload stdout exceeded its bound"));
        return;
      }
      stdout += bytes.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      if (stderr.length >= stderrLimit) return;
      stderr += Buffer.from(chunk)
        .toString("utf8")
        .slice(0, stderrLimit - stderr.length);
    });
    child.stdin.on("error", (error) => finish(null, error));
    child.on("error", (error) => finish(null, error));
    child.on("close", (code, signal) => {
      if (receivedBytes !== input.sizeBytes) {
        finish(null, new Error("remote upload byte count mismatch"));
        return;
      }
      finish(
        code,
        signal && code === null
          ? new Error(`remote upload stopped by ${signal}`)
          : undefined,
      );
    });

    stream.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const bytes = Buffer.from(chunk);
      receivedBytes += bytes.byteLength;
      if (receivedBytes > input.sizeBytes) {
        stop();
        finish(null, new Error("remote upload exceeded its declared size"));
        return;
      }
      if (!child.stdin.write(bytes)) {
        stream.pause();
        child.stdin.once("drain", () => {
          if (!settled) stream.resume();
        });
      }
    });
    stream.on("error", (error) => finish(null, error));
    stream.on("end", () => {
      if (!settled) child.stdin.end();
    });
  });
}

function boundedPositive(value: number | undefined, fallback: number): number {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0
    ? value
    : fallback;
}
