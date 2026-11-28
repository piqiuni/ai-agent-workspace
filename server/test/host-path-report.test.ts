import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";

const repo = path.resolve(import.meta.dirname, "..", "..");

function compileOnce() {
  execFileSync(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "server/tsconfig.json"], {
    cwd: repo,
    stdio: "ignore",
  });
}

function sshResult(stdout: string, code = 0): {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number | null;
  timedOut: boolean;
} {
  return { ok: code === 0, stdout, stderr: "", code, timedOut: false };
}

test("compiled host path report loads", () => {
  compileOnce();
  assert.ok(true);
});

test("local Host reports a canonical existing workspace directory", async () => {
  const { reportHostPath } = await import("../dist/hostPathReport.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-hub-path-report-"));
  const nested = path.join(root, "workspace");
  fs.mkdirSync(nested);

  const report = await reportHostPath({ name: "local fixture", kind: "local" }, nested);
  assert.equal(report.hostRoot, fs.realpathSync(nested));
  assert.equal(report.platform, process.platform === "win32" ? "win32" : "posix");
  assert.equal(
    report.caseSensitivity,
    process.platform === "win32"
      ? "insensitive"
      : process.platform === "darwin"
        ? "unknown"
        : "sensitive",
  );
  assert.equal(report.homePath, os.homedir());

  fs.rmSync(root, { recursive: true, force: true });
});

test("local Host rejects a missing workspace directory", async () => {
  const { HostPathReportError, reportHostPath } = await import("../dist/hostPathReport.js");
  const missing = path.join(os.tmpdir(), `codex-hub-missing-${Date.now()}`);
  await assert.rejects(
    () => reportHostPath({ name: "local fixture", kind: "local" }, missing),
    (error: unknown) =>
      error instanceof HostPathReportError && error.code === "path_unverified",
  );
});

test("SSH Host report parses the adapter's own platform and home", async () => {
  const { reportHostPath } = await import("../dist/hostPathReport.js");
  const report = await reportHostPath(
    { name: "ssh fixture", kind: "ssh", sshTarget: "fixture" },
    "/srv/repo",
    {
      runRemoteAsync: async () =>
        sshResult("root=/srv/repo\nplatform=Linux\nhome=/home/dev\n"),
    },
  );
  assert.deepEqual(report, {
    hostRoot: "/srv/repo",
    platform: "posix",
    caseSensitivity: "sensitive",
    homePath: "/home/dev",
  });
});

test("SSH Host distinguishes missing paths from offline transports", async () => {
  const { HostPathReportError, reportHostPath } = await import("../dist/hostPathReport.js");
  await assert.rejects(
    () =>
      reportHostPath(
        { name: "ssh fixture", kind: "ssh", sshTarget: "fixture" },
        "/srv/missing",
        { runRemoteAsync: async () => sshResult("missing\n", 3) },
      ),
    (error: unknown) =>
      error instanceof HostPathReportError && error.code === "path_unverified",
  );
  await assert.rejects(
    () =>
      reportHostPath(
        { name: "ssh fixture", kind: "ssh", sshTarget: "fixture" },
        "/srv/repo",
        { runRemoteAsync: async () => sshResult("", 255) },
      ),
    (error: unknown) =>
      error instanceof HostPathReportError && error.code === "host_offline",
  );
});

test("SSH Host without a home report keeps homePath null", async () => {
  const { reportHostPath } = await import("../dist/hostPathReport.js");
  const report = await reportHostPath(
    { name: "ssh fixture", kind: "ssh", sshTarget: "fixture" },
    "/srv/repo",
    {
      runRemoteAsync: async () => sshResult("root=/srv/repo\nplatform=Darwin\nhome=\n"),
    },
  );
  assert.deepEqual(report, {
    hostRoot: "/srv/repo",
    platform: "posix",
    caseSensitivity: "unknown",
    homePath: null,
  });
});

test("WS and Agent Hosts do not fabricate path reports", async () => {
  const { HostPathReportError, reportHostPath } = await import("../dist/hostPathReport.js");
  for (const config of [
    { name: "ws fixture", kind: "ws", wsUrl: "ws://127.0.0.1:1" },
    { name: "agent fixture", kind: "agent", agentId: "missing" },
  ]) {
    await assert.rejects(
      () => reportHostPath(config, "/tmp/workspace"),
      (error: unknown) =>
        error instanceof HostPathReportError && error.code === "platform_unsupported",
    );
  }
});
