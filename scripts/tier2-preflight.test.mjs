import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { buildPreflightScript, buildSshArgs, configFromEnv } from "./tier2-ssh-config.mjs";
import {
  formatTier2PreflightReport,
  runTier2Preflight,
  TIER2_PREFLIGHT_VERSION,
} from "./tier2-preflight.mjs";

const HOST = "tier2.test.example";
const USER = "aiaw-test";
const EMPTY_SSH_CONFIG = process.platform === "win32" ? "NUL" : "/dev/null";

async function makeFixture(t, {
  host = HOST,
  port = null,
  overrides = {},
  skipKey = false,
  skipKnownHosts = false,
} = {}) {
  const runId = randomBytes(8).toString("hex");
  const root = path.join(os.tmpdir(), `ai-agent-workspace-tier2-${runId}`);
  const sshDir = path.join(root, "ssh");
  const keyPath = path.join(sshDir, "id_ed25519");
  const knownHostsPath = path.join(sshDir, "known_hosts");
  await fs.promises.mkdir(sshDir, { recursive: true });

  if (!skipKey) {
    await fs.promises.writeFile(keyPath, "fixture-private-key\n", { mode: 0o600 });
  }
  if (!skipKnownHosts) {
    const field = port !== null && Number(port) !== 22 ? `[${host}]:${port}` : host;
    await fs.promises.writeFile(
      knownHostsPath,
      `${field} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFIXTURE\n`,
      { mode: 0o600 },
    );
  }

  const env = {
    CODEX_SSH_TIER2_HOST: host,
    CODEX_SSH_TIER2_USER: USER,
    CODEX_SSH_TIER2_ROOT: root,
    CODEX_SSH_TIER2_REMOTE_ROOT: `/home/${USER}/.cache/ai-agent-workspace-tier2-${runId}`,
    CODEX_SSH_TIER2_BRANCH: `tier2/preflight-${runId}`,
    CODEX_SSH_TIER2_APP_SERVER: "managed-websocket",
    CODEX_SSH_TIER2_MODEL_MODE: "none",
  };
  if (port !== null) env.CODEX_SSH_TIER2_PORT = String(port);
  Object.assign(env, overrides);

  t.after(async () => {
    await fs.promises.rm(root, { recursive: true, force: true });
  });
  return { env, keyPath, knownHostsPath, root, runId };
}

function remoteReport(env) {
  return [
    `user=${env.CODEX_SSH_TIER2_USER}`,
    "hostname=unit-test-host",
    `workspace=${env.CODEX_SSH_TIER2_REMOTE_ROOT}/workspace`,
    `branch=${env.CODEX_SSH_TIER2_BRANCH}`,
    `codex_home=${env.CODEX_SSH_TIER2_REMOTE_ROOT}/codex-home`,
    "codex_bin=/usr/local/bin/codex",
    "codex_version=codex 0.0.0-test",
  ].join("\n");
}

function recordingRunner(stdout = "") {
  const calls = [];
  const runner = async (args, options) => {
    calls.push({ args, options });
    return { status: 0, stdout, stderr: "", error: null, signal: null };
  };
  return { calls, runner };
}

function codes(report) {
  return report.issues.map((issue) => issue.code);
}

test("dry-run audits an isolated contract and never invokes the SSH runner", async (t) => {
  const fixture = await makeFixture(t);
  let calls = 0;
  const report = await runTier2Preflight({
    env: fixture.env,
    mode: "dry-run",
    sshRunner: async () => {
      calls += 1;
      throw new Error("dry-run must not reach the SSH runner");
    },
  });

  assert.equal(calls, 0);
  assert.equal(report.version, TIER2_PREFLIGHT_VERSION);
  assert.equal(report.mode, "dry-run");
  assert.equal(report.ok, true);
  assert.equal(report.network.allowed, false);
  assert.equal(report.network.connected, false);
  assert.equal(report.ssh.attempted, false);
  assert.equal(report.artifacts.root.exists, true);
  assert.equal(report.artifacts.root.isDirectory, true);
  assert.equal(report.artifacts.sshKey.exists, true);
  assert.equal(report.artifacts.sshKey.isFile, true);
  assert.equal(report.artifacts.knownHosts.entryMatched, true);
  assert.deepEqual(report.boundary, {
    writesRemote: false,
    startsGateway: false,
    modelRequests: false,
    usesDefaultUserSession: false,
    usesRealProject: false,
    usesRealCredentials: false,
  });

  const text = formatTier2PreflightReport(report);
  assert.match(text, /Tier-2 SSH preflight: dry-run/);
  assert.match(text, /boundary: read_only=true gateway=false model=false/);

  const script = buildPreflightScript(configFromEnv(fixture.env));
  assert.match(script, /id -un/);
  assert.match(script, /pwd -P/);
  assert.doesNotMatch(script, /apply_patch|thread\/|turn\/|rm |mv |cp |mkdir|curl|wget/);
});

test("dry-run fails fast when local key or known_hosts is missing", async (t) => {
  const fixture = await makeFixture(t, { skipKey: true, skipKnownHosts: true });
  const { calls, runner } = recordingRunner();
  const report = await runTier2Preflight({ env: fixture.env, mode: "dry-run", sshRunner: runner });

  assert.equal(calls.length, 0);
  assert.equal(report.ok, false);
  assert.equal(report.refusal.code, "contract_incomplete");
  assert.ok(codes(report).includes("key_missing"));
  assert.ok(codes(report).includes("known_hosts_missing"));
  assert.equal(report.artifacts.sshKey.exists, false);
});

test("dry-run rejects dangerous isolation values before any SSH runner", async (t) => {
  const fixture = await makeFixture(t, {
    overrides: {
      CODEX_SSH_TIER2_USER: "root",
      CODEX_SSH_TIER2_BRANCH: "main",
      CODEX_SSH_TIER2_CODEX_HOME: "/home/aiaw-test/.codex",
    },
  });
  const { calls, runner } = recordingRunner();
  const report = await runTier2Preflight({ env: fixture.env, mode: "dry-run", sshRunner: runner });

  assert.equal(calls.length, 0);
  assert.equal(report.ok, false);
  assert.ok(codes(report).includes("invalid_user"));
  assert.ok(codes(report).includes("protected_branch"));
  assert.ok(codes(report).includes("remote_path_outside_root"));
});

test("dry-run rejects a known_hosts file without an entry for the target", async (t) => {
  const fixture = await makeFixture(t);
  await fs.promises.writeFile(
    fixture.knownHostsPath,
    "another-host.example ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFIXTURE\n",
  );
  const { calls, runner } = recordingRunner();
  const report = await runTier2Preflight({ env: fixture.env, mode: "dry-run", sshRunner: runner });

  assert.equal(calls.length, 0);
  assert.equal(report.ok, false);
  assert.ok(codes(report).includes("known_hosts_no_entry"));
  assert.equal(report.artifacts.knownHosts.entryMatched, false);
});

test("preflight refuses network access without the explicit environment gate", async (t) => {
  const fixture = await makeFixture(t);
  const { calls, runner } = recordingRunner();
  const report = await runTier2Preflight({ env: fixture.env, mode: "preflight", sshRunner: runner });

  assert.equal(calls.length, 0);
  assert.equal(report.ok, false);
  assert.equal(report.network.allowNetwork, false);
  assert.equal(report.network.allowed, false);
  assert.equal(report.ssh.attempted, false);
  assert.equal(report.refusal.code, "network_gate_closed");
  assert.ok(codes(report).includes("network_gate_closed"));
});

test("preflight refuses an unsafe contract even when the network gate is open", async (t) => {
  const fixture = await makeFixture(t, {
    overrides: {
      CODEX_SSH_TIER2_ALLOW_NETWORK: "1",
      CODEX_SSH_TIER2_SSH_KEY: path.join(os.homedir(), ".ssh", "id_ed25519"),
    },
  });
  const { calls, runner } = recordingRunner();
  const report = await runTier2Preflight({ env: fixture.env, mode: "preflight", sshRunner: runner });

  assert.equal(calls.length, 0);
  assert.equal(report.ok, false);
  assert.equal(report.refusal.code, "contract_incomplete");
  assert.ok(codes(report).includes("key_outside_root"));
});

test("preflight refuses unknown Tier-2 environment keys", async (t) => {
  const fixture = await makeFixture(t, {
    overrides: {
      CODEX_SSH_TIER2_ALLOW_NETWORK: "1",
      CODEX_SSH_TIER2_TOKEN: "must-not-exist",
    },
  });
  const { calls, runner } = recordingRunner();
  const report = await runTier2Preflight({ env: fixture.env, mode: "preflight", sshRunner: runner });

  assert.equal(calls.length, 0);
  assert.equal(report.ok, false);
  assert.ok(codes(report).includes("unknown_env_key"));
});

test("preflight runs exactly one injected read-only SSH command and validates its report", async (t) => {
  const fixture = await makeFixture(t, {
    port: 2222,
    overrides: { CODEX_SSH_TIER2_ALLOW_NETWORK: "1" },
  });
  const { calls, runner } = recordingRunner(remoteReport(fixture.env));
  const report = await runTier2Preflight({ env: fixture.env, mode: "preflight", sshRunner: runner });

  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.args[0], "-F");
  assert.equal(call.args[1], EMPTY_SSH_CONFIG);
  assert.equal(call.args.filter((arg) => arg === "-F").length, 1);
  assert.ok(call.args.includes("BatchMode=yes"));
  assert.ok(call.args.includes("StrictHostKeyChecking=yes"));
  assert.ok(call.args.includes(`GlobalKnownHostsFile=${EMPTY_SSH_CONFIG}`));
  assert.ok(!call.args.includes("-tt"));
  assert.match(call.args.at(-1), /id -un/);
  assert.equal(call.options.timeoutMs, 20_000);

  assert.equal(report.ok, true);
  assert.equal(report.network.allowed, true);
  assert.equal(report.network.connected, true);
  assert.equal(report.ssh.attempted, true);
  assert.equal(report.ssh.exitStatus, 0);
  assert.equal(report.ssh.report.hostname, "unit-test-host");
  assert.equal(report.artifacts.knownHosts.entryMatched, true);
});

test("preflight surfaces one failed SSH command without retrying", async (t) => {
  const fixture = await makeFixture(t, {
    overrides: { CODEX_SSH_TIER2_ALLOW_NETWORK: "1" },
  });
  let calls = 0;
  const report = await runTier2Preflight({
    env: fixture.env,
    mode: "preflight",
    sshRunner: async () => {
      calls += 1;
      return {
        status: 255,
        stdout: "",
        stderr: "Permission denied (publickey).",
        error: null,
        signal: null,
      };
    },
  });

  assert.equal(calls, 1);
  assert.equal(report.ok, false);
  assert.equal(report.ssh.attempted, true);
  assert.equal(report.ssh.exitStatus, 255);
  assert.equal(report.refusal.code, "ssh_failed");
  assert.match(report.ssh.stderr, /Permission denied/);
});

test("preflight rejects a remote report that escaped the fixture root", async (t) => {
  const fixture = await makeFixture(t, {
    overrides: { CODEX_SSH_TIER2_ALLOW_NETWORK: "1" },
  });
  const stdout = remoteReport(fixture.env).replace(
    `workspace=${fixture.env.CODEX_SSH_TIER2_REMOTE_ROOT}/workspace`,
    "workspace=/home/aiaw-test/project",
  );
  const { calls, runner } = recordingRunner(stdout);
  const report = await runTier2Preflight({ env: fixture.env, mode: "preflight", sshRunner: runner });

  assert.equal(calls.length, 1);
  assert.equal(report.ok, false);
  assert.equal(report.refusal.code, "remote_contract_mismatch");
  assert.ok(report.ssh.errors.some((error) => error.startsWith("workspace:")));
});

test("a missing profile alias fails before SSH", async (t) => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "tier2-profiles-"));
  t.after(async () => {
    await fs.promises.rm(dir, { recursive: true, force: true });
  });
  const { calls, runner } = recordingRunner();
  const report = await runTier2Preflight({
    env: {},
    mode: "dry-run",
    profileAlias: "zgca_pro6000",
    profileDir: dir,
    sshRunner: runner,
  });

  assert.equal(calls.length, 0);
  assert.equal(report.ok, false);
  assert.ok(codes(report).includes("profile_not_found"));
});

test("dry-run rejects an incomplete environment contract", async () => {
  const { calls, runner } = recordingRunner();
  const report = await runTier2Preflight({
    env: { CODEX_SSH_TIER2_ALLOW_NETWORK: "1" },
    mode: "dry-run",
    sshRunner: runner,
  });

  assert.equal(calls.length, 0);
  assert.equal(report.ok, false);
  assert.ok(report.issues.some((issue) =>
    issue.code === "missing_config" && issue.field === "CODEX_SSH_TIER2_HOST"));
});

test("buildSshArgs and buildPreflightScript stay pinned and read-only", () => {
  const env = {
    CODEX_SSH_TIER2_HOST: HOST,
    CODEX_SSH_TIER2_USER: USER,
    CODEX_SSH_TIER2_ROOT: path.join(os.tmpdir(), "ai-agent-workspace-tier2-0123abcd"),
    CODEX_SSH_TIER2_REMOTE_ROOT: `/home/${USER}/.cache/ai-agent-workspace-tier2-0123abcd`,
    CODEX_SSH_TIER2_BRANCH: "tier2/preflight-0123abcd",
  };
  const config = configFromEnv(env);
  const args = buildSshArgs(config);
  assert.equal(args[0], "-F");
  assert.equal(args[1], EMPTY_SSH_CONFIG);
  assert.ok(args.includes("IdentitiesOnly=yes"));
  assert.ok(args.includes("StrictHostKeyChecking=yes"));
  assert.ok(args.includes(`GlobalKnownHostsFile=${EMPTY_SSH_CONFIG}`));
  assert.ok(args.at(-1).startsWith("'") && args.at(-1).endsWith("'"));
  assert.doesNotMatch(buildPreflightScript(config), /apply_patch|thread\/|turn\/|rm |mv |cp |mkdir/);
});
