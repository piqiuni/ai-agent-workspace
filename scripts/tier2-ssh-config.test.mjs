import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import {
  buildPreflightScript,
  buildSshArgs,
  configFromEnv,
  parsePreflightReport,
  shellQuote,
  validatePreflightReport,
  validateTier2Config,
} from "./tier2-ssh-config.mjs";

const root = path.resolve(
  process.platform === "win32" ? "C:\\Temp" : "/tmp",
  "ai-agent-workspace-tier2-0123abcd",
);
const remoteRoot = "/home/aiaw-test/.cache/ai-agent-workspace-tier2-0123abcd";
const validEnv = {
  CODEX_SSH_TIER2_HOST: "zgca_pro6000",
  CODEX_SSH_TIER2_USER: "aiaw-test",
  CODEX_SSH_TIER2_ROOT: root,
  CODEX_SSH_TIER2_REMOTE_ROOT: remoteRoot,
  CODEX_SSH_TIER2_BRANCH: "tier2/preflight-0123abcd",
  CODEX_SSH_TIER2_APP_SERVER: "managed-websocket",
  CODEX_SSH_TIER2_MODEL_MODE: "none",
};

function codes(env) {
  return validateTier2Config(configFromEnv(env)).map((issue) => issue.code);
}

test("accepts a fully isolated Tier-2 contract", () => {
  const config = configFromEnv(validEnv);
  assert.deepEqual(validateTier2Config(config), []);
  assert.equal(config.sshKeyPath, path.join(root, "ssh", "id_ed25519"));
  assert.equal(config.knownHostsPath, path.join(root, "ssh", "known_hosts"));
  assert.equal(config.codexHome, `${remoteRoot}/codex-home`);
  assert.equal(config.workspace, `${remoteRoot}/workspace`);
});

test("rejects root, default homes and default branches", () => {
  assert.ok(codes({ ...validEnv, CODEX_SSH_TIER2_USER: "root" }).includes("invalid_user"));
  assert.ok(codes({ ...validEnv, CODEX_SSH_TIER2_BRANCH: "main" }).includes("protected_branch"));
  assert.ok(codes({ ...validEnv, CODEX_SSH_TIER2_BRANCH: "feature" }).includes("protected_branch"));
  assert.ok(codes({ ...validEnv, CODEX_SSH_TIER2_CODEX_HOME: "/home/aiaw-test/.codex" })
    .includes("remote_path_outside_root"));
});

test("rejects keys and projects outside the per-run root", () => {
  assert.ok(codes({ ...validEnv, CODEX_SSH_TIER2_SSH_KEY: "C:\\Users\\aiaw\\.ssh\\id_ed25519" })
    .includes("key_outside_root"));
  assert.ok(codes({ ...validEnv, CODEX_SSH_TIER2_WORKSPACE: "/home/aiaw-test/project" })
    .includes("remote_path_outside_root"));
  assert.ok(codes({ ...validEnv, CODEX_SSH_TIER2_REMOTE_ROOT: "/home/aiaw-test/work" })
    .includes("remote_root_not_isolated"));
});

test("requires a loopback endpoint for any synthetic model", () => {
  assert.ok(codes({ ...validEnv, CODEX_SSH_TIER2_MODEL_MODE: "synthetic-loopback" })
    .includes("missing_config"));
  assert.ok(codes({
    ...validEnv,
    CODEX_SSH_TIER2_MODEL_MODE: "synthetic-loopback",
    CODEX_SSH_TIER2_MODEL_ENDPOINT: "https://api.example.com/v1",
  }).includes("invalid_model_endpoint"));
});

test("preflight is read-only, strict and quotes remote paths", () => {
  const config = configFromEnv(validEnv);
  const args = buildSshArgs(config);
  assert.ok(args.includes("BatchMode=yes"));
  assert.ok(args.includes("StrictHostKeyChecking=yes"));
  assert.ok(args.includes(`UserKnownHostsFile=${config.knownHostsPath}`));
  assert.ok(args.includes("IdentitiesOnly=yes"));
  assert.ok(!args.includes("-tt"));
  const script = buildPreflightScript(config);
  assert.match(script, /id -un/);
  assert.match(script, /pwd -P/);
  assert.match(script, /git rev-parse --abbrev-ref HEAD/);
  assert.doesNotMatch(script, /apply_patch|thread\/start|rm -rf|mkdir/);
  assert.equal(shellQuote("a'b"), "'a'\\''b'");
});

test("preflight report must match config and stay inside the remote root", () => {
  const config = configFromEnv(validEnv);
  const report = parsePreflightReport([
    `user=${config.user}`,
    "hostname=test-box",
    `workspace=${config.workspace}`,
    `branch=${config.branch}`,
    `codex_home=${config.codexHome}`,
    "codex_bin=/usr/local/bin/codex",
    "codex_version=codex 0.172.0",
  ].join("\n"));
  assert.deepEqual(validatePreflightReport(config, report), []);

  const escaped = parsePreflightReport([
    `user=${config.user}`,
    "hostname=test-box",
    "workspace=/home/aiaw-test/project",
    `branch=${config.branch}`,
    `codex_home=${config.codexHome}`,
    "codex_bin=/usr/local/bin/codex",
    "codex_version=codex 0.172.0",
  ].join("\n"));
  assert.ok(validatePreflightReport(config, escaped).some((error) => error.startsWith("workspace:")));
});
