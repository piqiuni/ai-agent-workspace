import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  artifactState,
  currentCommit,
  sourceFingerprint,
  validateBuildStamp,
} from "./build-stamp.mjs";
import { sanitizeText } from "./evidence.mjs";
import {
  classifyCleanupOwnership,
  LAUNCH_FLAG,
  listeningPids,
  parsePidOutput,
  parseWindowsPortOwners,
  stopOwnedProcess,
  WINDOWS_PORT_BEGIN,
  WINDOWS_PORT_END,
} from "./ownership.mjs";
import { createExclusiveEvidenceDirectory, validateRunId } from "./run-files.mjs";

const execFileAsync = promisify(execFile);
const launchId = "launch-123";
const owned = {
  pid: 4100,
  processWasAlive: true,
  portOwners: [4100],
  commandLine: `node server/dist/index.js ${LAUNCH_FLAG}=${launchId}`,
  launchId,
  sentinelMatches: true,
};

test("cleanup ownership requires exact launch identity, sentinel, PID, and exclusive port ownership", () => {
  assert.equal(classifyCleanupOwnership(owned).action, "kill");

  const reusedPid = classifyCleanupOwnership({
    ...owned,
    commandLine: "node another-workload.js",
  });
  assert.equal(reusedPid.action, "refuse");
  assert.equal(reusedPid.processOwnedByVerification, false);
  assert.match(reusedPid.refusedReason, /launch identity/);

  const foreignOwner = classifyCleanupOwnership({ ...owned, portOwners: [5000] });
  assert.equal(foreignOwner.action, "refuse");
  assert.equal(foreignOwner.portReleased, false);
  assert.deepEqual(foreignOwner.portOwners, [5000]);

  const mixedOwner = classifyCleanupOwnership({ ...owned, portOwners: [4100, 5000] });
  assert.equal(mixedOwner.action, "refuse");
  assert.equal(mixedOwner.portReleased, false);

  const rebound = classifyCleanupOwnership({
    ...owned,
    processWasAlive: false,
    portOwners: [5000],
  });
  assert.equal(rebound.action, "refuse");
  assert.equal(rebound.portReleased, false);

  assert.equal(
    classifyCleanupOwnership({ ...owned, sentinelMatches: false }).action,
    "refuse",
  );
  const released = classifyCleanupOwnership({
    ...owned,
    processWasAlive: false,
    portOwners: [],
  });
  assert.equal(released.action, "none");
  assert.equal(released.portReleased, true);
});

test("port owner parsers and POSIX lsof failures fail closed", async () => {
  assert.deepEqual(parsePidOutput("42\n7\n42\n", "fixture"), [7, 42]);
  assert.throws(() => parsePidOutput("42\nnot-a-pid\n", "fixture"), /invalid PID/);

  const calls = [];
  const empty = await listeningPids(4321, {
    platform: "linux",
    execFileAsync: async (command, args) => {
      calls.push([command, args]);
      throw Object.assign(new Error("no matches"), { code: 1, stdout: "", stderr: "" });
    },
  });
  assert.deepEqual(empty, []);
  assert.equal(calls[0][0], "lsof");
  assert.ok(calls[0][1].includes("-iTCP@127.0.0.1:4321"));

  await assert.rejects(
    listeningPids(4321, {
      platform: "linux",
      execFileAsync: async () => {
        throw Object.assign(new Error("tool unavailable"), { code: 127, stdout: "", stderr: "missing" });
      },
    }),
    /Could not inspect loopback port/,
  );
});

test("Windows port ownership requires complete sentinels and fails closed on query errors", async () => {
  const calls = [];
  const complete = await listeningPids(5432, {
    platform: "win32",
    execFileAsync: async (command, args) => {
      calls.push([command, args]);
      return {
        stdout: `${WINDOWS_PORT_BEGIN}\n42\n7\n${WINDOWS_PORT_END}\n`,
        stderr: "",
      };
    },
  });
  assert.deepEqual(complete, [7, 42]);
  assert.equal(calls[0][0], "pwsh");
  assert.match(calls[0][1].join(" "), /ErrorActionPreference = 'Stop'/);
  assert.deepEqual(parseWindowsPortOwners(`${WINDOWS_PORT_BEGIN}\n${WINDOWS_PORT_END}`), []);

  await assert.rejects(
    listeningPids(5432, {
      platform: "win32",
      execFileAsync: async () => ({ stdout: "", stderr: "" }),
    }),
    /complete sentinels/,
  );
  await assert.rejects(
    listeningPids(5432, {
      platform: "win32",
      execFileAsync: async () => ({ stdout: "unexpected owners output\n", stderr: "" }),
    }),
    /complete sentinels/,
  );
  await assert.rejects(
    listeningPids(5432, {
      platform: "win32",
      execFileAsync: async () => {
        throw Object.assign(new Error("Get-NetTCPConnection failed"), {
          code: 42,
          stdout: `${WINDOWS_PORT_BEGIN}\n`,
          stderr: "cmdlet failed",
        });
      },
    }),
    /Could not inspect loopback port/,
  );
});

test("stop escalation rechecks full ownership and refuses on PID reuse or port rebind", async () => {
  const verified = classifyCleanupOwnership(owned);
  const reusedPid = classifyCleanupOwnership({
    ...owned,
    commandLine: "node different-run.js",
  });
  const reboundPort = classifyCleanupOwnership({ ...owned, portOwners: [5000] });

  for (const [stageDecision, pattern] of [
    [reusedPid, /launch identity/],
    [reboundPort, /foreign process/],
  ]) {
    const decisions = [verified, verified, stageDecision];
    const signals = [];
    const result = await stopOwnedProcess({
      pid: owned.pid,
      checkOwnership: async () => decisions.shift() ?? stageDecision,
      signal: async (_pid, signal) => signals.push(signal),
      isAlive: () => true,
      waitForExit: async () => false,
      listPortOwners: async () => {
        throw new Error("post-exit port query must not run after refused escalation");
      },
      allowEscalation: true,
      gracePolls: 1,
      escalationPolls: 1,
    });
    assert.equal(result.action, "refuse");
    assert.equal(result.portReleased, false);
    assert.match(result.refusedReason, /ownership changed before escalation/);
    assert.match(result.refusedReason, pattern);
    assert.deepEqual(signals, ["SIGTERM"], "unsafe SIGKILL escalation was sent");
  }

  let alive = true;
  const signals = [];
  const escalated = await stopOwnedProcess({
    pid: owned.pid,
    checkOwnership: async () => verified,
    signal: async (_pid, signal) => {
      signals.push(signal);
      if (signal === "SIGKILL") alive = false;
    },
    isAlive: () => alive,
    waitForExit: async () => !alive,
    listPortOwners: async () => [],
    allowEscalation: true,
    gracePolls: 1,
    escalationPolls: 1,
  });
  assert.equal(escalated.action, "killed");
  assert.equal(escalated.portReleased, true);
  assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
});

test("evidence sanitization redacts JSON-escaped paths, cookies, keys, and launch identity", () => {
  const rawRoot = "C:\\Users\\private-user\\AppData\\Local\\Temp\\sovrel-verify-workspace-abc";
  const state = {
    adminUser: "verify-user",
    adminPassword: "secret-password",
    sessionCookie: "ch_session=secret-cookie",
    instanceToken: "instance-secret",
    launchId: "launch-secret",
    workspaceRoot: rawRoot,
    dataDir: "C:\\Users\\private-user\\AppData\\Local\\Temp\\sovrel-verify-data-abc",
    homeDir: "C:\\Users\\private-user\\AppData\\Local\\Temp\\sovrel-verify-home-abc",
    repoRoot: "C:\\Projects\\private-repo",
  };
  const input = JSON.stringify({
    path: `${rawRoot}\\alpha`,
    cookie: "ch_session=secret-cookie",
    password: "secret-password",
    launch: "launch-secret",
    log: "token=instance-secret C:\\Users\\someone\\private.txt",
    key: "-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----",
  });
  const output = sanitizeText(input, state);
  for (const secret of [
    "private-user",
    "secret-password",
    "secret-cookie",
    "instance-secret",
    "launch-secret",
    "private.txt",
    "BEGIN PRIVATE KEY",
  ]) {
    assert.equal(output.includes(secret), false, `${secret} leaked`);
  }
  for (const alias of ["$VERIFY_WORKSPACE", "$VERIFY_SESSION", "$VERIFY_LAUNCH_ID", "%USERPROFILE%"]) {
    assert.ok(output.includes(alias), `missing ${alias}`);
  }
});

test("evidence run directories are unique and never reusable", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "verify-sovrel-run-test-"));
  try {
    assert.equal(validateRunId("run-1"), "run-1");
    assert.throws(() => validateRunId("../escape"), /run-id/);
    await assert.rejects(
      createExclusiveEvidenceDirectory(root, "build-stamp.json"),
      /reserved/,
    );
    const first = await createExclusiveEvidenceDirectory(root, "run-1");
    assert.equal(path.basename(first), "run-1");
    await assert.rejects(
      createExclusiveEvidenceDirectory(root, "run-1"),
      (error) => error?.code === "EEXIST",
    );
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("build stamps bind exact source inputs to current artifact bytes", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "verify-sovrel-stamp-test-"));
  try {
    await fsp.mkdir(path.join(root, "server", "src"), { recursive: true });
    await fsp.mkdir(path.join(root, "server", "dist"), { recursive: true });
    await fsp.mkdir(path.join(root, "web", "src"), { recursive: true });
    await fsp.mkdir(path.join(root, "web", "dist"), { recursive: true });
    await fsp.writeFile(path.join(root, "package.json"), '{"version":"1.0.0"}\n');
    await fsp.writeFile(path.join(root, "server", "src", "index.ts"), "export const version = 1;\n");
    await fsp.writeFile(path.join(root, "web", "src", "main.ts"), "console.log(1);\n");
    await fsp.writeFile(path.join(root, "server", "dist", "index.js"), "server-v1\n");
    await fsp.writeFile(path.join(root, "web", "dist", "index.html"), "<h1>v1</h1>\n");
    await execFileAsync("git", ["init", "-q"], { cwd: root });
    await execFileAsync("git", ["config", "user.email", "verify@example.invalid"], { cwd: root });
    await execFileAsync("git", ["config", "user.name", "Verify Test"], { cwd: root });
    await execFileAsync("git", ["add", "package.json", "server/src/index.ts", "web/src/main.ts"], {
      cwd: root,
    });
    await execFileAsync("git", ["commit", "-q", "-m", "fixture"], { cwd: root });

    const source = await sourceFingerprint(root);
    const artifacts = await artifactState(root);
    const stampPath = path.join(root, "artifacts", "verify-sovrel", "build-stamp.json");
    await fsp.mkdir(path.dirname(stampPath), { recursive: true });
    await fsp.writeFile(
      stampPath,
      JSON.stringify({
        schemaVersion: 1,
        builtAt: new Date().toISOString(),
        commitSha: await currentCommit(root),
        platform: process.platform,
        arch: process.arch,
        node: process.version,
        sourceFingerprint: source,
        artifactTreeSha256: artifacts.treeSha256,
        artifactFileCount: artifacts.fileCount,
        artifacts: artifacts.files,
      }),
    );
    const valid = await validateBuildStamp(root);
    assert.equal(valid.source.sha256, source.sha256);

    await fsp.writeFile(path.join(root, "web", "src", "main.ts"), "console.log(2);\n");
    await assert.rejects(validateBuildStamp(root), /source fingerprint differs/);
    await fsp.writeFile(path.join(root, "web", "src", "main.ts"), "console.log(1);\n");
    await fsp.writeFile(path.join(root, "web", "dist", "index.html"), "<h1>tampered</h1>\n");
    await assert.rejects(validateBuildStamp(root), /artifacts differ/);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});
