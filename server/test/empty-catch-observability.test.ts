import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { prepareServerDist } from "./dist-fixture.ts";

const distDir = prepareServerDist();
const distModule = (name: string) => pathToFileURL(path.join(distDir, name)).href;

function captureStderr(): { lines: string[]; restore: () => void } {
  const original = process.stderr.write;
  const lines: string[] = [];
  process.stderr.write = ((chunk: string | Uint8Array) => {
    lines.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stderr.write;
  return {
    lines,
    restore: () => {
      process.stderr.write = original;
    },
  };
}

function temporaryDir(prefix: string): string {
  return path.join(os.tmpdir(), `${prefix}-${crypto.randomUUID()}`);
}

type FakeChild = {
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  killed: boolean;
  kill: () => boolean;
  once: () => void;
  removeListener: () => void;
  stderr: { on: () => void };
};

function exitedChild(code: number): FakeChild {
  return {
    exitCode: code,
    signalCode: null,
    killed: false,
    kill: () => true,
    once: () => undefined,
    removeListener: () => undefined,
    stderr: { on: () => undefined },
  };
}

test("host-connection reports an unconfirmed remote cleanup", async () => {
  const { HostConnection } = await import(distModule("rpc/host-connection.js"));
  const failures: string[] = [];
  const runtime = {
    spawn: ((command: string) => {
      // 1: remote app-server, 2: SSH forward, 3: cleanup attempt.
      failures.push(command);
      return exitedChild(failures.length === 3 ? 255 : 1);
    }) as unknown as typeof import("node:child_process").spawn,
    fetch: (async () => {
      throw Object.assign(new Error("connect refused"), { code: "ECONNREFUSED" });
    }) as unknown as typeof fetch,
    sleep: async () => undefined,
    now: () => Date.now(),
    availablePort: async () => 43_210,
    createWebSocketTransport: (() => {
      throw new Error("websocket transport is not used by this fixture");
    }) as never,
  };
  const connection = new HostConnection(
    {
      id: "observability-ssh-host",
      userId: "observability-user",
      config: {
        name: "fixture",
        kind: "ssh",
        sshTarget: "fixture@example.invalid",
        codexSshTransport: "managed-websocket",
      },
      createdAt: 1,
      updatedAt: 1,
    },
    runtime,
  );
  const capture = captureStderr();
  try {
    await assert.rejects(connection.ensureConnected(), /exited with code 1/);
  } finally {
    capture.restore();
  }
  const text = capture.lines.join("");
  assert.match(text, /\[host-connection\] .*remote cleanup unconfirmed \(attempt 1\/2\)/);
  assert.equal(text.includes("/tmp/"), false);
  await connection.closeAsync();
});

test("db rollback failure is reported without swallowing the original error", async () => {
  const dataDir = temporaryDir("empty-catch-db");
  fs.mkdirSync(dataDir, { recursive: true });
  process.env.CODEX_HUB_DATA = dataDir;
  const { db, confirmDelegationDispatchIntentsAtomic } = await import(distModule("db.js"));
  const originalExec = db.exec.bind(db);
  const capture = captureStderr();
  db.exec = ((sql: string, ...rest: unknown[]) => {
    if (sql === "ROLLBACK") {
      throw Object.assign(new Error("rollback unavailable"), { code: "SQLITE_IOERR" });
    }
    return originalExec(sql, ...(rest as never[]));
  }) as typeof db.exec;
  try {
    assert.throws(
      () =>
        confirmDelegationDispatchIntentsAtomic({
          userId: "observability-user",
          delegationIds: ["missing-delegation"],
        }),
      /dispatch intent changed/,
    );
  } finally {
    db.exec = originalExec as typeof db.exec;
    capture.restore();
  }
  const text = capture.lines.join("");
  assert.match(text, /\[db\] .*"context":"transaction_rollback".*"code":"SQLITE_IOERR"/);
  db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("db startup schema failures are not swallowed", () => {
  const dataDir = temporaryDir("empty-catch-db-schema");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, "hub.db"), "not a sqlite database");
  const script = [
    `process.env.CODEX_HUB_DATA = ${JSON.stringify(dataDir)};`,
    `await import(${JSON.stringify(distModule("db.js"))});`,
  ].join("\n");
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", script], {
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /SQLITE|database/i);
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("Claude transcript IO failures are classified as upstream failures", async () => {
  const { readClaudeTranscript, ClaudeTranscriptError } = await import(
    distModule("claude.js")
  );
  const home = temporaryDir("empty-catch-claude");
  const project = path.join(home, "projects", "fixture-project");
  fs.mkdirSync(project, { recursive: true });
  const session = path.join(project, "session-1.jsonl");
  fs.writeFileSync(
    session,
    JSON.stringify({
      type: "user",
      uuid: "user-1",
      message: { role: "user", content: [{ type: "text", text: "fixture prompt" }] },
    }),
  );
  const config = { name: "claude fixture", kind: "local", claudeHome: home };

  const originalOpen = fs.openSync;
  const capture = captureStderr();
  fs.openSync = (() => {
    throw Object.assign(new Error("permission denied"), { code: "EACCES" });
  }) as typeof fs.openSync;
  try {
    await assert.rejects(
      readClaudeTranscript(config, "session-1"),
      (error: unknown) =>
        error instanceof ClaudeTranscriptError &&
        error.status === 502 &&
        error.code === "upstream_failed",
    );
  } finally {
    fs.openSync = originalOpen;
    capture.restore();
  }
  assert.match(capture.lines.join(""), /\[claude\] .*"context":"session_read".*"code":"EACCES"/);

  const brokenHome = temporaryDir("empty-catch-claude-broken");
  fs.mkdirSync(brokenHome, { recursive: true });
  fs.writeFileSync(path.join(brokenHome, "projects"), "not a directory");
  const secondCapture = captureStderr();
  try {
    await assert.rejects(
      readClaudeTranscript(
        { name: "claude fixture", kind: "local", claudeHome: brokenHome },
        "session-1",
      ),
      (error: unknown) =>
        error instanceof ClaudeTranscriptError &&
        error.status === 502 &&
        error.code === "upstream_failed",
    );
  } finally {
    secondCapture.restore();
  }
  assert.match(
    secondCapture.lines.join(""),
    /\[claude\] .*"context":"session_find_root".*"code":"ENOTDIR"/,
  );

  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(brokenHome, { recursive: true, force: true });
});

test("memory-write reports temporary file cleanup failures", async () => {
  const { applyWorkspaceMemory, MemoryApplyError } = await import(
    distModule("memoryWrite.js")
  );
  const { memoryContentHash } = await import(distModule("memoryScope.js"));
  const root = temporaryDir("empty-catch-memory");
  fs.mkdirSync(root, { recursive: true });
  const target = path.join(root, "PROJECT_MEMORY.md");
  fs.writeFileSync(target, "# Memory\n");
  const baseline = memoryContentHash(fs.readFileSync(target, "utf8"));

  const originalRename = fs.renameSync;
  const originalRm = fs.rmSync;
  const capture = captureStderr();
  fs.renameSync = (() => {
    throw Object.assign(new Error("rename denied"), { code: "EPERM" });
  }) as typeof fs.renameSync;
  fs.rmSync = (() => {
    throw Object.assign(new Error("remove denied"), { code: "EPERM" });
  }) as typeof fs.rmSync;
  try {
    await assert.rejects(
      applyWorkspaceMemory(
        { name: "local fixture", kind: "local" },
        {
          workspaceId: "observability-workspace",
          root,
          semantics: {
            platform: process.platform === "win32" ? "win32" : "posix",
            caseSensitivity: process.platform === "win32" ? "insensitive" : "sensitive",
            homePath: null,
          },
        },
        {
          document: "PROJECT_MEMORY.md",
          content: "# New memory\n",
          baselineHash: baseline,
        },
      ),
      (error: unknown) => error instanceof MemoryApplyError && error.code === "write_failed",
    );
  } finally {
    fs.renameSync = originalRename;
    fs.rmSync = originalRm;
    capture.restore();
  }
  const text = capture.lines.join("");
  assert.match(text, /"operation":"local_rename".*"reason":"EPERM"/);
  assert.match(text, /"operation":"local_tmp_cleanup".*"reason":"EPERM"/);
  assert.equal(text.includes(root), false);
  fs.rmSync(root, { recursive: true, force: true });
});
