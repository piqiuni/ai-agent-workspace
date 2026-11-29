import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  buildObserverScript,
  buildObserverSshArgs,
  buildPreflightScript,
  buildSshArgs,
  configFromEnv,
  loadTier2Profile,
  parseTier2Profile,
  parsePreflightReport,
  shellQuote,
  validatePreflightReport,
  validateTier2Config,
  validateTier2Env,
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

test("profile parser accepts the explicit isolated contract", () => {
  const parsed = parseTier2Profile([
    "# Tier-2 profile: no credentials, no connection",
    "",
    "CODEX_SSH_TIER2_HOST=zgca_pro6000",
    "export CODEX_SSH_TIER2_USER='aiaw-test'",
    'CODEX_SSH_TIER2_BRANCH="tier2/preflight-0123abcd"',
  ].join("\n"));

  assert.deepEqual(parsed.issues, []);
  assert.equal(parsed.values.CODEX_SSH_TIER2_HOST, "zgca_pro6000");
  assert.equal(parsed.values.CODEX_SSH_TIER2_USER, "aiaw-test");
  assert.equal(parsed.values.CODEX_SSH_TIER2_BRANCH, "tier2/preflight-0123abcd");
});

test("profile parser rejects unknown, duplicate and gate-changing keys", () => {
  const parsed = parseTier2Profile([
    "CODEX_SSH_TIER2_HOST=zgca_pro6000",
    "CODEX_SSH_TIER2_HOST=other-host",
    "CODEX_SSH_TIER2_ALLOW_NETWORK=1",
    "CODEX_SSH_TIER2_RUN_ID=0123abcd",
    "CODEX_SSH_TIER2_TOKEN=secret",
    "CODEX_SSH_TIER2_USER=",
    "CODEX_SSH_TIER2_BRANCH='unterminated",
    "not a key value pair",
  ].join("\n"));
  const codes = parsed.issues.map((issue) => issue.code);

  assert.ok(codes.includes("profile_duplicate_key"));
  assert.ok(codes.includes("profile_forbidden_key"));
  assert.ok(codes.includes("profile_unknown_key"));
  assert.ok(codes.includes("profile_empty_value"));
  assert.ok(codes.includes("profile_syntax"));
  assert.equal(parsed.values.CODEX_SSH_TIER2_HOST, "zgca_pro6000");
  assert.equal(parsed.values.CODEX_SSH_TIER2_ALLOW_NETWORK, undefined);
});

test("profile loader validates aliases and refuses missing profiles", async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "tier2-profiles-"));
  await fs.promises.writeFile(path.join(dir, "zgca_pro6000.env"), "CODEX_SSH_TIER2_HOST=zgca_pro6000\n");

  const loaded = await loadTier2Profile("zgca_pro6000", { profileDir: dir });
  assert.deepEqual(loaded.issues, []);
  assert.equal(loaded.values.CODEX_SSH_TIER2_HOST, "zgca_pro6000");
  assert.equal(loaded.path, path.join(dir, "zgca_pro6000.env"));

  const missing = await loadTier2Profile("other-host", { profileDir: dir });
  assert.ok(missing.issues.some((issue) => issue.code === "profile_not_found"));

  const traversal = await loadTier2Profile("../zgca_pro6000", { profileDir: dir });
  assert.ok(traversal.issues.some((issue) => issue.code === "invalid_profile_alias"));

  await fs.promises.rm(dir, { recursive: true, force: true });
});

test("profile values expand an explicit run id and explicit env wins", () => {
  const profile = {
    alias: "zgca_pro6000",
    path: "C:\\profiles\\zgca_pro6000.env",
    values: {
      CODEX_SSH_TIER2_HOST: "profile-host",
      CODEX_SSH_TIER2_USER: "aiaw-test",
      CODEX_SSH_TIER2_ROOT: path.join(path.dirname(root), "ai-agent-workspace-tier2-{runId}"),
      CODEX_SSH_TIER2_REMOTE_ROOT: "/home/aiaw-test/.cache/ai-agent-workspace-tier2-{runId}",
      CODEX_SSH_TIER2_BRANCH: "tier2/preflight-{runId}",
    },
    issues: [],
  };
  const config = configFromEnv({
    CODEX_SSH_TIER2_HOST: "zgca_pro6000",
    CODEX_SSH_TIER2_RUN_ID: "deadbeef",
  }, profile);

  assert.deepEqual(validateTier2Config(config), []);
  assert.equal(config.host, "zgca_pro6000");
  assert.equal(config.runId, "deadbeef");
  assert.equal(config.profileAlias, "zgca_pro6000");
  assert.equal(config.root, path.join(path.dirname(root), "ai-agent-workspace-tier2-deadbeef"));
  assert.equal(config.remoteRoot, "/home/aiaw-test/.cache/ai-agent-workspace-tier2-deadbeef");
  assert.equal(config.branch, "tier2/preflight-deadbeef");

  const missingRunId = configFromEnv({}, profile);
  assert.ok(validateTier2Config(missingRunId).some((issue) =>
    issue.code === "missing_config" && issue.field === "CODEX_SSH_TIER2_RUN_ID"));

  const invalidRunId = configFromEnv({ CODEX_SSH_TIER2_RUN_ID: "not-hex" }, profile);
  assert.ok(validateTier2Config(invalidRunId).some((issue) => issue.code === "invalid_run_id"));
});

test("environment validation rejects unknown keys and a loose network gate", () => {
  assert.deepEqual(validateTier2Env(validEnv), []);
  assert.ok(validateTier2Env({ ...validEnv, CODEX_SSH_TIER2_SSH_KEYRING: "x" })
    .some((issue) => issue.code === "unknown_env_key"));
  assert.ok(validateTier2Env({ ...validEnv, CODEX_SSH_TIER2_ALLOW_NETWORK: "true" })
    .some((issue) => issue.code === "invalid_allow_network"));
  assert.ok(validateTier2Env({ ...validEnv, CODEX_SSH_TIER2_PROFILE: "../zgca_pro6000" })
    .some((issue) => issue.code === "invalid_profile_alias"));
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

test("preflight pins OpenSSH to an empty client config source", () => {
  const config = configFromEnv(validEnv);
  const args = buildSshArgs(config);
  const emptyConfig = process.platform === "win32" ? "NUL" : "/dev/null";
  const configOption = args.indexOf("-F");

  assert.equal(configOption, 0);
  assert.equal(args[configOption + 1], emptyConfig);
  assert.equal(args.filter((arg) => arg === "-F").length, 1);
});

test("observer preflight is read-only and never starts app-server", () => {
  const config = configFromEnv(validEnv);
  const args = buildObserverSshArgs(config);
  const script = buildObserverScript(config);
  const emptyConfig = process.platform === "win32" ? "NUL" : "/dev/null";

  assert.equal(args[0], "-F");
  assert.equal(args[1], emptyConfig);
  assert.ok(args.includes("BatchMode=yes"));
  assert.ok(args.includes("StrictHostKeyChecking=yes"));
  assert.ok(args.includes(`UserKnownHostsFile=${config.knownHostsPath}`));
  assert.equal(args.at(-5), "--");
  assert.equal(args.at(-4), `${config.user}@${config.host}`);
  assert.equal(args.at(-3), "sh");
  assert.equal(args.at(-2), "-c");
  assert.match(script, /observer_protocol=unavailable/);
  assert.match(script, /observer_read_only=true/);
  assert.match(script, /observer_model=false/);
  assert.match(script, /observer_shell=false/);
  assert.match(script, /observer_session=false/);
  assert.doesNotMatch(script, /app-server|thread\/start|turn\/start|exec|rm -rf|mkdir/);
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
