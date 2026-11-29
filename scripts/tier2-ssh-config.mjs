import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const TIER2_PREFIX = "ai-agent-workspace-tier2-";
export const TIER2_APP_SERVER_MODES = ["managed-websocket", "proxy", "none"];
export const TIER2_MODEL_MODES = ["none", "synthetic-loopback"];

const PROTECTED_BRANCHES = new Set(["HEAD", "main", "master"]);
const DEFAULT_SSH_DIR = path.join(os.homedir(), ".ssh");
const HOST_RE = /^[A-Za-z0-9_.:-]{1,200}$/;
const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const REMOTE_ROOT_RE = /^\/(?:[A-Za-z0-9._-]+\/)*ai-agent-workspace-tier2-[a-f0-9]{8,32}$/;
const LOOPBACK_MODEL_RE = /^http:\/\/127\.0\.0\.1:\d{1,5}(?:[/?#][^\s]*)?$/;

function trimmed(value) {
  return String(value ?? "").trim();
}

function isPathWithin(root, target) {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function isPosixWithin(root, target) {
  const normalizedRoot = root.replace(/\/+$/, "");
  return target === normalizedRoot || target.startsWith(`${normalizedRoot}/`);
}

function addIssue(issues, code, field, message) {
  issues.push({ code, field, message });
}

/**
 * Resolve the Tier-2 harness contract from environment variables.
 *
 * Paths intentionally default inside the declared harness roots. Anything that
 * points at a default user home, `.ssh`, or a real project path is rejected by
 * `validateTier2Config` before a network call can be considered.
 */
export function configFromEnv(env = process.env) {
  const root = trimmed(env.CODEX_SSH_TIER2_ROOT);
  const remoteRoot = trimmed(env.CODEX_SSH_TIER2_REMOTE_ROOT);
  const rawPort = trimmed(env.CODEX_SSH_TIER2_PORT);
  return {
    host: trimmed(env.CODEX_SSH_TIER2_HOST),
    port: rawPort ? Number(rawPort) : null,
    user: trimmed(env.CODEX_SSH_TIER2_USER),
    root,
    sshKeyPath: trimmed(env.CODEX_SSH_TIER2_SSH_KEY)
      || (root ? path.join(root, "ssh", "id_ed25519") : ""),
    knownHostsPath: trimmed(env.CODEX_SSH_TIER2_KNOWN_HOSTS)
      || (root ? path.join(root, "ssh", "known_hosts") : ""),
    remoteRoot,
    codexHome: trimmed(env.CODEX_SSH_TIER2_CODEX_HOME)
      || (remoteRoot ? `${remoteRoot}/codex-home` : ""),
    workspace: trimmed(env.CODEX_SSH_TIER2_WORKSPACE)
      || (remoteRoot ? `${remoteRoot}/workspace` : ""),
    branch: trimmed(env.CODEX_SSH_TIER2_BRANCH),
    appServer: trimmed(env.CODEX_SSH_TIER2_APP_SERVER) || "managed-websocket",
    codexBin: trimmed(env.CODEX_SSH_TIER2_CODEX_BIN) || "codex",
    modelMode: trimmed(env.CODEX_SSH_TIER2_MODEL_MODE) || "none",
    modelEndpoint: trimmed(env.CODEX_SSH_TIER2_MODEL_ENDPOINT),
  };
}

/**
 * Validate only the isolation contract. Filesystem existence is checked by
 * `validateTier2Artifacts` so dry-run can explain an incomplete setup.
 */
export function validateTier2Config(config) {
  const issues = [];

  if (!config.host) addIssue(issues, "missing_config", "CODEX_SSH_TIER2_HOST", "SSH alias or hostname is required");
  else if (!HOST_RE.test(config.host) || config.host.includes("@")) {
    addIssue(issues, "invalid_host", "CODEX_SSH_TIER2_HOST", "host must not include a user or shell syntax");
  }

  if (config.port !== null && (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535)) {
    addIssue(issues, "invalid_port", "CODEX_SSH_TIER2_PORT", "port must be an integer in 1..65535");
  }

  if (!config.user) addIssue(issues, "missing_config", "CODEX_SSH_TIER2_USER", "dedicated test user is required");
  else if (!USER_RE.test(config.user)) {
    addIssue(issues, "invalid_user", "CODEX_SSH_TIER2_USER", "user must be a plain lowercase account name");
  } else if (config.user === "root") {
    addIssue(issues, "invalid_user", "CODEX_SSH_TIER2_USER", "root is not an isolated test account");
  }

  if (!config.root) addIssue(issues, "missing_config", "CODEX_SSH_TIER2_ROOT", "local artifact root is required");
  else {
    if (!path.isAbsolute(config.root)) {
      addIssue(issues, "invalid_root", "CODEX_SSH_TIER2_ROOT", "local artifact root must be absolute");
    }
    if (!path.basename(path.resolve(config.root)).startsWith(TIER2_PREFIX)) {
      addIssue(issues, "invalid_root", "CODEX_SSH_TIER2_ROOT",
        `local artifact root basename must start with ${TIER2_PREFIX}`);
    }
    if (path.resolve(config.root) === path.resolve(os.homedir())) {
      addIssue(issues, "invalid_root", "CODEX_SSH_TIER2_ROOT", "home directory cannot be the harness root");
    }
  }

  if (!config.sshKeyPath) {
    addIssue(issues, "missing_config", "CODEX_SSH_TIER2_SSH_KEY", "dedicated SSH key is required");
  } else if (!path.isAbsolute(config.sshKeyPath)) {
    addIssue(issues, "key_outside_root", "CODEX_SSH_TIER2_SSH_KEY", "SSH key path must be absolute");
  } else if (config.root && !isPathWithin(config.root, config.sshKeyPath)) {
    addIssue(issues, "key_outside_root", "CODEX_SSH_TIER2_SSH_KEY",
      "SSH key must live inside the harness root, never the user's real key directory");
  } else if (isPathWithin(DEFAULT_SSH_DIR, config.sshKeyPath)) {
    addIssue(issues, "key_outside_root", "CODEX_SSH_TIER2_SSH_KEY",
      "the default ~/.ssh key directory is not a test credential");
  }

  if (!config.knownHostsPath) {
    addIssue(issues, "missing_config", "CODEX_SSH_TIER2_KNOWN_HOSTS",
      "pinned known_hosts file is required for strict host-key checking");
  } else if (!path.isAbsolute(config.knownHostsPath)) {
    addIssue(issues, "known_hosts_outside_root", "CODEX_SSH_TIER2_KNOWN_HOSTS", "known_hosts path must be absolute");
  } else if (config.root && !isPathWithin(config.root, config.knownHostsPath)) {
    addIssue(issues, "known_hosts_outside_root", "CODEX_SSH_TIER2_KNOWN_HOSTS",
      "known_hosts must live inside the harness root");
  } else if (isPathWithin(DEFAULT_SSH_DIR, config.knownHostsPath)) {
    addIssue(issues, "known_hosts_outside_root", "CODEX_SSH_TIER2_KNOWN_HOSTS",
      "the default ~/.ssh known_hosts is not a test fixture");
  }

  if (!config.remoteRoot) {
    addIssue(issues, "missing_config", "CODEX_SSH_TIER2_REMOTE_ROOT", "remote per-run fixture root is required");
  } else if (!REMOTE_ROOT_RE.test(config.remoteRoot)) {
    addIssue(issues, "remote_root_not_isolated", "CODEX_SSH_TIER2_REMOTE_ROOT",
      `remote root must be absolute and end with ${TIER2_PREFIX}<8-32 hex chars>`);
  }

  for (const [field, value] of [
    ["CODEX_SSH_TIER2_CODEX_HOME", config.codexHome],
    ["CODEX_SSH_TIER2_WORKSPACE", config.workspace],
  ]) {
    if (!value) addIssue(issues, "missing_config", field, `${field} is required`);
    else if (!value.startsWith("/")) addIssue(issues, "remote_path_outside_root", field, `${field} must be absolute`);
    else if (config.remoteRoot && !isPosixWithin(config.remoteRoot, value)) {
      addIssue(issues, "remote_path_outside_root", field, `${field} must live inside the per-run remote root`);
    } else if (config.remoteRoot && value === config.remoteRoot) {
      addIssue(issues, "remote_path_outside_root", field, `${field} must be a child of the remote root`);
    }
  }

  if (config.codexHome && config.codexHome.replace(/\/+$/, "").endsWith("/.codex")) {
    addIssue(issues, "remote_path_outside_root", "CODEX_SSH_TIER2_CODEX_HOME",
      "a default ~/.codex home is not an isolated test home");
  }

  if (!config.branch) addIssue(issues, "missing_config", "CODEX_SSH_TIER2_BRANCH", "disposable test branch is required");
  else if (!BRANCH_RE.test(config.branch) || config.branch.includes("..")) {
    addIssue(issues, "invalid_branch", "CODEX_SSH_TIER2_BRANCH", "branch contains unsupported characters");
  } else if (PROTECTED_BRANCHES.has(config.branch)) {
    addIssue(issues, "protected_branch", "CODEX_SSH_TIER2_BRANCH", "main, master and HEAD are not test branches");
  } else if (!config.branch.startsWith("tier2-") && !config.branch.startsWith("tier2/")) {
    addIssue(issues, "protected_branch", "CODEX_SSH_TIER2_BRANCH",
      "branch must use the tier2- or tier2/ prefix");
  }

  if (!TIER2_APP_SERVER_MODES.includes(config.appServer)) {
    addIssue(issues, "invalid_app_server", "CODEX_SSH_TIER2_APP_SERVER",
      `app-server mode must be one of ${TIER2_APP_SERVER_MODES.join(", ")}`);
  }
  if (config.appServer !== "none" && (!config.codexBin || /[\s]/.test(config.codexBin))) {
    addIssue(issues, "invalid_codex_bin", "CODEX_SSH_TIER2_CODEX_BIN",
      "codexBin must be a path or command without whitespace when a runtime is requested");
  }

  if (!TIER2_MODEL_MODES.includes(config.modelMode)) {
    addIssue(issues, "invalid_model_mode", "CODEX_SSH_TIER2_MODEL_MODE",
      `model mode must be one of ${TIER2_MODEL_MODES.join(", ")}`);
  }
  if (config.modelMode === "synthetic-loopback") {
    if (!config.modelEndpoint) {
      addIssue(issues, "missing_config", "CODEX_SSH_TIER2_MODEL_ENDPOINT",
        "synthetic-loopback requires an explicit loopback endpoint");
    } else if (!LOOPBACK_MODEL_RE.test(config.modelEndpoint)) {
      addIssue(issues, "invalid_model_endpoint", "CODEX_SSH_TIER2_MODEL_ENDPOINT",
        "synthetic model endpoint must be http://127.0.0.1:<port>");
    }
  } else if (config.modelEndpoint) {
    addIssue(issues, "invalid_model_endpoint", "CODEX_SSH_TIER2_MODEL_ENDPOINT",
      "model endpoint is only valid with synthetic-loopback mode");
  }

  return issues;
}

export async function validateTier2Artifacts(config) {
  const issues = [];
  const warnings = [];

  try {
    const root = await fs.promises.stat(config.root);
    if (!root.isDirectory()) addIssue(issues, "root_missing", "CODEX_SSH_TIER2_ROOT", "local artifact root is not a directory");
  } catch {
    addIssue(issues, "root_missing", "CODEX_SSH_TIER2_ROOT", "local artifact root does not exist");
  }

  try {
    const key = await fs.promises.stat(config.sshKeyPath);
    if (!key.isFile()) addIssue(issues, "key_missing", "CODEX_SSH_TIER2_SSH_KEY", "SSH key is not a file");
    if (process.platform !== "win32" && (key.mode & 0o077) !== 0) {
      warnings.push("SSH key is readable by group or others; use mode 0600");
    }
  } catch {
    addIssue(issues, "key_missing", "CODEX_SSH_TIER2_SSH_KEY", "dedicated SSH key does not exist");
  }

  try {
    const knownHosts = await fs.promises.stat(config.knownHostsPath);
    if (!knownHosts.isFile()) addIssue(issues, "known_hosts_missing", "CODEX_SSH_TIER2_KNOWN_HOSTS",
      "known_hosts is not a file");
  } catch {
    addIssue(issues, "known_hosts_missing", "CODEX_SSH_TIER2_KNOWN_HOSTS",
      "pinned known_hosts does not exist; import the test host key explicitly");
  }

  return { issues, warnings };
}

export function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

export function buildPreflightScript(config) {
  const codex = shellQuote(config.codexBin);
  return [
    "set -eu",
    'printf "user=%s\\n" "$(id -un)"',
    'printf "hostname=%s\\n" "$(uname -n)"',
    `cd ${shellQuote(config.workspace)} && printf "workspace=%s\\n" "$(pwd -P)"`,
    `cd ${shellQuote(config.workspace)} && printf "branch=%s\\n" "$(git rev-parse --abbrev-ref HEAD)"`,
    `cd ${shellQuote(config.codexHome)} && printf "codex_home=%s\\n" "$(pwd -P)"`,
    `printf "codex_bin=%s\\n" "$(command -v ${codex} 2>/dev/null || true)"`,
    `printf "codex_version=%s\\n" "$(command -v ${codex} >/dev/null 2>&1 && ${codex} --version 2>/dev/null | head -n 1 || true)"`,
  ].join("; ");
}

export function buildSshArgs(config) {
  const args = [
    "-T",
    "-o", "BatchMode=yes",
    "-o", "ConnectTimeout=8",
    "-o", "StrictHostKeyChecking=yes",
    "-o", `UserKnownHostsFile=${config.knownHostsPath}`,
    "-i", config.sshKeyPath,
    "-o", "IdentitiesOnly=yes",
  ];
  if (config.port !== null) args.push("-p", String(config.port));
  args.push("--", `${config.user}@${config.host}`, "sh", "-c", buildPreflightScript(config));
  return args;
}

export function parsePreflightReport(stdout) {
  const report = {};
  for (const line of String(stdout).split(/\r?\n/)) {
    const match = line.match(/^([a-z_]+)=(.*)$/);
    if (match) report[match[1]] = match[2];
  }
  return report;
}

export function validatePreflightReport(config, report) {
  const errors = [];
  const expect = (key, value) => {
    if (report[key] !== value) errors.push(`${key}: expected ${JSON.stringify(value)}, got ${JSON.stringify(report[key] ?? "")}`);
  };
  expect("user", config.user);
  expect("workspace", config.workspace);
  expect("branch", config.branch);
  expect("codex_home", config.codexHome);
  if (!isPosixWithin(config.remoteRoot, report.workspace ?? "")) {
    errors.push("workspace: canonical path escaped the remote fixture root");
  }
  if (!isPosixWithin(config.remoteRoot, report.codex_home ?? "")) {
    errors.push("codex_home: canonical path escaped the remote fixture root");
  }
  if (config.appServer !== "none" && !report.codex_bin) {
    errors.push(`codex_bin: ${config.codexBin} is not executable on the test Host`);
  }
  if (config.appServer !== "none" && !report.codex_version) {
    errors.push("codex_version: executable did not report a version");
  }
  return errors;
}

export function describePlan(config) {
  return {
    tier: "tier2",
    defaultMode: "dry-run",
    target: `${config.user}@${config.host}${config.port ? `:${config.port}` : ""}`,
    isolation: {
      localRoot: config.root,
      sshKey: config.sshKeyPath,
      knownHosts: config.knownHostsPath,
      remoteRoot: config.remoteRoot,
      codexHome: config.codexHome,
      workspace: config.workspace,
      branch: config.branch,
      appServer: config.appServer,
      modelMode: config.modelMode,
      modelEndpoint: config.modelMode === "synthetic-loopback" ? config.modelEndpoint : null,
    },
    steps: [
      "Validate the explicit isolation contract and local test key; never load ~/.ssh credentials.",
      "Refuse network access unless --preflight and CODEX_SSH_TIER2_ALLOW_NETWORK=1 are both present.",
      "Run one bounded, read-only SSH preflight: user, hostname, canonical workspace, branch, isolated CODEX_HOME and CLI version.",
      "A later slice starts an isolated Gateway under the local root, creates this SSH Host and exercises probe/telemetry/session cleanup.",
      "Full session and approval lifecycle remains disabled until the preflight and Tier-1 WSL fixture both pass.",
    ],
    boundary: {
      writesRemote: false,
      startsGateway: false,
      modelRequests: false,
      usesDefaultUserSession: false,
      usesRealProject: false,
      usesRealCredentials: false,
    },
  };
}

export function usage() {
  return [
    "Usage:",
    "  node scripts/smoke-codex-ssh-tier2.mjs                 # dry-run plan",
    "  node scripts/smoke-codex-ssh-tier2.mjs --preflight     # bounded read-only SSH check",
    "",
    "Required environment:",
    "  CODEX_SSH_TIER2_HOST             SSH alias or hostname",
    "  CODEX_SSH_TIER2_USER             dedicated, non-root test account",
    "  CODEX_SSH_TIER2_ROOT             local artifact root, basename ai-agent-workspace-tier2-<id>",
    "  CODEX_SSH_TIER2_REMOTE_ROOT      /.../ai-agent-workspace-tier2-<8-32 hex>",
    "  CODEX_SSH_TIER2_BRANCH           disposable branch prefixed tier2- or tier2/",
    "",
    "Optional environment:",
    "  CODEX_SSH_TIER2_PORT             SSH port",
    "  CODEX_SSH_TIER2_SSH_KEY          default <root>/ssh/id_ed25519",
    "  CODEX_SSH_TIER2_KNOWN_HOSTS      default <root>/ssh/known_hosts",
    "  CODEX_SSH_TIER2_CODEX_HOME       default <remote-root>/codex-home",
    "  CODEX_SSH_TIER2_WORKSPACE        default <remote-root>/workspace",
    "  CODEX_SSH_TIER2_APP_SERVER       managed-websocket | proxy | none",
    "  CODEX_SSH_TIER2_CODEX_BIN        default codex",
    "  CODEX_SSH_TIER2_MODEL_MODE       none | synthetic-loopback",
    "  CODEX_SSH_TIER2_MODEL_ENDPOINT   required for synthetic-loopback",
    "  CODEX_SSH_TIER2_ALLOW_NETWORK=1  required for --preflight",
  ].join("\n");
}
