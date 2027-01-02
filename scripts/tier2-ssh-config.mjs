import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const TIER2_PREFIX = "ai-agent-workspace-tier2-";
export const TIER2_APP_SERVER_MODES = ["managed-websocket", "proxy", "none"];
export const TIER2_MODEL_MODES = ["none", "synthetic-loopback"];
export const TIER2_PROFILE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "tier2-profiles");
export const TIER2_PROFILE_ALIAS_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const TIER2_RUN_ID_RE = /^[a-f0-9]{8,32}$/;
export const TIER2_RUN_ID_TOKEN = "{runId}";

export const TIER2_PROFILE_ENV_KEYS = [
  "CODEX_SSH_TIER2_HOST",
  "CODEX_SSH_TIER2_PORT",
  "CODEX_SSH_TIER2_USER",
  "CODEX_SSH_TIER2_ROOT",
  "CODEX_SSH_TIER2_SSH_KEY",
  "CODEX_SSH_TIER2_KNOWN_HOSTS",
  "CODEX_SSH_TIER2_REMOTE_ROOT",
  "CODEX_SSH_TIER2_CODEX_HOME",
  "CODEX_SSH_TIER2_WORKSPACE",
  "CODEX_SSH_TIER2_BRANCH",
  "CODEX_SSH_TIER2_APP_SERVER",
  "CODEX_SSH_TIER2_CODEX_BIN",
  "CODEX_SSH_TIER2_MODEL_MODE",
  "CODEX_SSH_TIER2_MODEL_ENDPOINT",
];

export const TIER2_ENV_KEYS = [
  ...TIER2_PROFILE_ENV_KEYS,
  "CODEX_SSH_TIER2_PROFILE",
  "CODEX_SSH_TIER2_RUN_ID",
  "CODEX_SSH_TIER2_ALLOW_NETWORK",
];

const TIER2_PROFILE_KEYS = new Set(TIER2_PROFILE_ENV_KEYS);
const TIER2_FORBIDDEN_PROFILE_KEYS = new Set([
  "CODEX_SSH_TIER2_PROFILE",
  "CODEX_SSH_TIER2_RUN_ID",
  "CODEX_SSH_TIER2_ALLOW_NETWORK",
]);
const TIER2_PROFILE_MAX_BYTES = 64 * 1024;

const PROTECTED_BRANCHES = new Set(["HEAD", "main", "master"]);
const DEFAULT_SSH_DIR = path.join(os.homedir(), ".ssh");
const HOST_RE = /^[A-Za-z0-9_.:-]{1,200}$/;
const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const REMOTE_ROOT_RE = /^\/(?:[A-Za-z0-9._-]+\/)*ai-agent-workspace-tier2-[a-f0-9]{8,32}$/;
const LOOPBACK_MODEL_RE = /^http:\/\/127\.0\.0\.1:\d{1,5}(?:[/?#][^\s]*)?$/;
const EMPTY_SSH_CONFIG_SOURCE = process.platform === "win32" ? "NUL" : "/dev/null";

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
 * Parse a Tier-2 profile. Profiles are deliberately a tiny, strict key/value
 * format: no interpolation, no shell evaluation, no credentials, and no key
 * that can flip the network gate. Explicit environment values always win.
 */
export function parseTier2Profile(text) {
  const values = {};
  const issues = [];
  const seen = new Set();

  for (const [index, raw] of String(text).split(/\r?\n/).entries()) {
    const lineNo = index + 1;
    let line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("export ")) line = line.slice("export ".length).trimStart();

    const separator = line.indexOf("=");
    if (separator <= 0) {
      addIssue(issues, "profile_syntax", `line ${lineNo}`, "expected KEY=VALUE");
      continue;
    }

    const key = line.slice(0, separator).trim();
    let value = line.slice(separator + 1).trim();

    if (TIER2_FORBIDDEN_PROFILE_KEYS.has(key)) {
      addIssue(issues, "profile_forbidden_key", key,
        "profiles cannot set the profile selector, the per-run id, or the network gate");
      continue;
    }
    if (!TIER2_PROFILE_KEYS.has(key)) {
      addIssue(issues, "profile_unknown_key", key, "unknown Tier-2 profile key");
      continue;
    }
    if (seen.has(key)) {
      addIssue(issues, "profile_duplicate_key", key, "duplicate profile key");
      continue;
    }
    if (!value) {
      addIssue(issues, "profile_empty_value", key, "profile values cannot be empty");
      continue;
    }

    const quote = value[0] === "'" || value[0] === '"' ? value[0] : null;
    if (quote) {
      if (value.length < 2 || !value.endsWith(quote)) {
        addIssue(issues, "profile_syntax", key, "quoted value is not terminated");
        continue;
      }
      value = value.slice(1, -1);
    }
    if (value.includes("\u0000")) {
      addIssue(issues, "profile_syntax", key, "NUL is not valid in a profile value");
      continue;
    }

    values[key] = value;
    seen.add(key);
  }

  return { values, issues };
}

export function validateTier2Env(env = process.env) {
  const issues = [];

  for (const key of Object.keys(env)) {
    if (key.startsWith("CODEX_SSH_TIER2_") && !TIER2_ENV_KEYS.includes(key)) {
      addIssue(issues, "unknown_env_key", key,
        "unknown Tier-2 environment variable; remove it or extend the explicit contract");
    }
  }

  const profile = trimmed(env.CODEX_SSH_TIER2_PROFILE);
  if (profile && !TIER2_PROFILE_ALIAS_RE.test(profile)) {
    addIssue(issues, "invalid_profile_alias", "CODEX_SSH_TIER2_PROFILE",
      "profile alias must be lowercase letters, digits, underscore or dash");
  }

  const runId = trimmed(env.CODEX_SSH_TIER2_RUN_ID);
  if (runId && !TIER2_RUN_ID_RE.test(runId)) {
    addIssue(issues, "invalid_run_id", "CODEX_SSH_TIER2_RUN_ID",
      "run id must be 8-32 lowercase hex characters");
  }

  const allowNetwork = trimmed(env.CODEX_SSH_TIER2_ALLOW_NETWORK);
  if (allowNetwork && allowNetwork !== "1") {
    addIssue(issues, "invalid_allow_network", "CODEX_SSH_TIER2_ALLOW_NETWORK",
      "network gate only accepts the exact value 1");
  }

  return issues;
}

/**
 * Load one named profile from the checked-in profile directory. The alias is
 * validated before it becomes a filename, and the resolved path must remain
 * inside that directory. A missing profile is a configuration error, not a
 * reason to fall back to a default session or `~/.ssh`.
 */
export async function loadTier2Profile(alias, { profileDir = TIER2_PROFILE_DIR } = {}) {
  const value = trimmed(alias);
  const issues = [];

  if (!TIER2_PROFILE_ALIAS_RE.test(value)) {
    addIssue(issues, "invalid_profile_alias", "CODEX_SSH_TIER2_PROFILE",
      "profile alias must be lowercase letters, digits, underscore or dash");
    return { alias: value, path: null, values: {}, issues };
  }

  const dir = path.resolve(profileDir);
  const filePath = path.resolve(dir, `${value}.env`);
  if (!isPathWithin(dir, filePath)) {
    addIssue(issues, "profile_outside_root", "CODEX_SSH_TIER2_PROFILE",
      "profile path escaped the profile directory");
    return { alias: value, path: filePath, values: {}, issues };
  }

  let text;
  try {
    text = await fs.promises.readFile(filePath, "utf8");
  } catch (error) {
    const code = error?.code === "ENOENT" ? "profile_not_found" : "profile_unreadable";
    addIssue(issues, code, "CODEX_SSH_TIER2_PROFILE",
      code === "profile_not_found"
        ? `profile ${value} does not exist in ${dir}`
        : `profile ${value} could not be read`);
    return { alias: value, path: filePath, values: {}, issues };
  }

  if (text.length > TIER2_PROFILE_MAX_BYTES) {
    addIssue(issues, "profile_too_large", "CODEX_SSH_TIER2_PROFILE",
      `profile exceeds ${TIER2_PROFILE_MAX_BYTES} bytes`);
    return { alias: value, path: filePath, values: {}, issues };
  }

  const parsed = parseTier2Profile(text);
  return { alias: value, path: filePath, values: parsed.values, issues: [...issues, ...parsed.issues] };
}

/**
 * Resolve the Tier-2 harness contract from environment variables.
 *
 * Paths intentionally default inside the declared harness roots. Anything that
 * points at a default user home, `.ssh`, or a real project path is rejected by
 * `validateTier2Config` before a network call can be considered.
 */
export function configFromEnv(env = process.env, profile = {}) {
  const profileValues = profile.values ?? {};
  const explicit = {};
  for (const [key, raw] of Object.entries(env)) {
    if (TIER2_PROFILE_ENV_KEYS.includes(key) && trimmed(raw) !== "") explicit[key] = String(raw);
  }
  const merged = { ...profileValues, ...explicit };

  const runId = trimmed(env.CODEX_SSH_TIER2_RUN_ID);
  const usesRunIdTemplate = Object.values(merged).some((value) => String(value).includes(TIER2_RUN_ID_TOKEN));
  const expandRunId = (value) => {
    const text = String(value ?? "");
    return runId ? text.replaceAll(TIER2_RUN_ID_TOKEN, runId) : text;
  };

  const root = expandRunId(merged.CODEX_SSH_TIER2_ROOT);
  const remoteRoot = expandRunId(merged.CODEX_SSH_TIER2_REMOTE_ROOT);
  const rawPort = trimmed(merged.CODEX_SSH_TIER2_PORT);
  return {
    host: trimmed(merged.CODEX_SSH_TIER2_HOST),
    port: rawPort ? Number(rawPort) : null,
    user: trimmed(merged.CODEX_SSH_TIER2_USER),
    root,
    sshKeyPath: expandRunId(trimmed(merged.CODEX_SSH_TIER2_SSH_KEY))
      || (root ? path.join(root, "ssh", "id_ed25519") : ""),
    knownHostsPath: expandRunId(trimmed(merged.CODEX_SSH_TIER2_KNOWN_HOSTS))
      || (root ? path.join(root, "ssh", "known_hosts") : ""),
    remoteRoot,
    codexHome: expandRunId(trimmed(merged.CODEX_SSH_TIER2_CODEX_HOME))
      || (remoteRoot ? `${remoteRoot}/codex-home` : ""),
    workspace: expandRunId(trimmed(merged.CODEX_SSH_TIER2_WORKSPACE))
      || (remoteRoot ? `${remoteRoot}/workspace` : ""),
    branch: expandRunId(trimmed(merged.CODEX_SSH_TIER2_BRANCH)),
    appServer: trimmed(merged.CODEX_SSH_TIER2_APP_SERVER) || "managed-websocket",
    codexBin: trimmed(merged.CODEX_SSH_TIER2_CODEX_BIN) || "codex",
    modelMode: trimmed(merged.CODEX_SSH_TIER2_MODEL_MODE) || "none",
    modelEndpoint: expandRunId(trimmed(merged.CODEX_SSH_TIER2_MODEL_ENDPOINT)),
    profileAlias: profile.alias ?? (trimmed(env.CODEX_SSH_TIER2_PROFILE) || null),
    profilePath: profile.path ?? null,
    runId,
    usesRunIdTemplate,
  };
}

/**
 * Validate only the isolation contract. Filesystem existence is checked by
 * `validateTier2Artifacts` so dry-run can explain an incomplete setup.
 */
export function validateTier2Config(config) {
  const issues = [];

  if (!config.host) addIssue(issues, "missing_config", "CODEX_SSH_TIER2_HOST",
    "directly resolvable hostname or IP is required");
  else if (!HOST_RE.test(config.host) || config.host.includes("@")) {
    addIssue(issues, "invalid_host", "CODEX_SSH_TIER2_HOST",
      "host must be a directly resolvable hostname or IP without user or shell syntax");
  }

  if (config.port !== null && (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535)) {
    addIssue(issues, "invalid_port", "CODEX_SSH_TIER2_PORT", "port must be an integer in 1..65535");
  }

  if (config.runId && !TIER2_RUN_ID_RE.test(config.runId)) {
    addIssue(issues, "invalid_run_id", "CODEX_SSH_TIER2_RUN_ID",
      "run id must be 8-32 lowercase hex characters");
  }
  if (config.usesRunIdTemplate && !config.runId) {
    addIssue(issues, "missing_config", "CODEX_SSH_TIER2_RUN_ID",
      `profile uses ${TIER2_RUN_ID_TOKEN}; set a per-run 8-32 hex id explicitly`);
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

function knownHostsCandidates(config) {
  const candidates = [config.host];
  if (config.port !== null && config.port !== 22) {
    candidates.push(`[${config.host}]:${config.port}`, `${config.host}:${config.port}`);
  }
  return candidates;
}

function wildcardMatches(pattern, value) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const regex = new RegExp(`^${escaped.replace(/\*/g, ".*").replace(/\?/g, ".")}$`);
  return regex.test(value);
}

function knownHostsFieldMatches(field, candidates) {
  for (const raw of String(field).split(",")) {
    const entry = raw.trim();
    if (!entry || entry.startsWith("!") || entry.startsWith("|")) continue;
    for (const candidate of candidates) {
      if (entry === candidate) return true;
      if (/[*?]/.test(entry) && wildcardMatches(entry, candidate)) return true;
    }
  }
  return false;
}

async function inspectKnownHosts(pathValue, config) {
  const text = await fs.promises.readFile(pathValue, "utf8");
  const candidates = knownHostsCandidates(config);
  let hashed = false;
  for (const line of text.split(/\r?\n/)) {
    const value = line.trim();
    if (!value || value.startsWith("#")) continue;
    const fields = value.split(/\s+/);
    let hostField = fields[0];
    if (hostField.startsWith("@")) hostField = fields[1];
    if (!hostField) continue;
    if (hostField.startsWith("|1|") || hostField.includes("|1|")) {
      hashed = true;
      continue;
    }
    if (knownHostsFieldMatches(hostField, candidates)) return { matched: true, hashed };
  }
  return { matched: false, hashed };
}

export async function validateTier2Artifacts(config) {
  const issues = [];
  const warnings = [];
  const details = { root: null, sshKey: null, knownHosts: null };

  details.root = { path: config.root, exists: false, isDirectory: false };
  try {
    const root = await fs.promises.stat(config.root);
    details.root.exists = true;
    details.root.isDirectory = root.isDirectory();
    if (!root.isDirectory()) addIssue(issues, "root_missing", "CODEX_SSH_TIER2_ROOT", "local artifact root is not a directory");
  } catch {
    addIssue(issues, "root_missing", "CODEX_SSH_TIER2_ROOT", "local artifact root does not exist");
  }

  details.sshKey = { path: config.sshKeyPath, exists: false, isFile: false, mode: null };
  try {
    const key = await fs.promises.stat(config.sshKeyPath);
    details.sshKey.exists = true;
    details.sshKey.isFile = key.isFile();
    details.sshKey.mode = process.platform === "win32" ? null : key.mode & 0o777;
    if (!key.isFile()) addIssue(issues, "key_missing", "CODEX_SSH_TIER2_SSH_KEY", "SSH key is not a file");
    if (process.platform !== "win32" && (key.mode & 0o077) !== 0) {
      warnings.push("SSH key is readable by group or others; use mode 0600");
    }
  } catch {
    addIssue(issues, "key_missing", "CODEX_SSH_TIER2_SSH_KEY", "dedicated SSH key does not exist");
  }

  details.knownHosts = {
    path: config.knownHostsPath,
    exists: false,
    isFile: false,
    entryMatched: null,
    hashedEntries: false,
  };
  try {
    const knownHosts = await fs.promises.stat(config.knownHostsPath);
    details.knownHosts.exists = true;
    details.knownHosts.isFile = knownHosts.isFile();
    if (!knownHosts.isFile()) {
      addIssue(issues, "known_hosts_missing", "CODEX_SSH_TIER2_KNOWN_HOSTS",
        "known_hosts is not a file");
    } else {
      const entry = await inspectKnownHosts(config.knownHostsPath, config);
      details.knownHosts.entryMatched = entry.matched;
      details.knownHosts.hashedEntries = entry.hashed;
      if (!entry.matched) {
        if (entry.hashed) {
          warnings.push("known_hosts uses hashed entries; add an explicit plaintext test entry "
            + "to audit the target host locally");
        } else {
          addIssue(issues, "known_hosts_no_entry", "CODEX_SSH_TIER2_KNOWN_HOSTS",
            `no pinned known_hosts entry matches ${knownHostsCandidates(config).join(" or ")}`);
        }
      }
    }
  } catch {
    details.knownHosts.exists = false;
    addIssue(issues, "known_hosts_missing", "CODEX_SSH_TIER2_KNOWN_HOSTS",
      "pinned known_hosts is missing or unreadable; import the test host key explicitly");
  }

  return { issues, warnings, details };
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

/**
 * Read-only observer probe. This deliberately does not start app-server:
 * protocol initialization can create session state and may reach a model.
 * Keep the boundary explicit until a disposable synthetic app-server contract
 * is available on the target host.
 */
export function buildObserverScript(config) {
  const codex = shellQuote(config.codexBin);
  return [
    "set -eu",
    `test -d ${shellQuote(config.codexHome)}`,
    `test -d ${shellQuote(config.workspace)}`,
    `cd ${shellQuote(config.workspace)} && test "$(git rev-parse --abbrev-ref HEAD)" = ${shellQuote(config.branch)}`,
    `export CODEX_HOME=${shellQuote(config.codexHome)}`,
    `printf "observer_user=%s\\n" "$(id -un)"`,
    `printf "observer_workspace=%s\\n" "$(pwd -P)"`,
    `printf "observer_codex_home=%s\\n" "$CODEX_HOME"`,
    `printf "observer_codex_bin=%s\\n" "$(command -v ${codex} 2>/dev/null || true)"`,
    `printf "observer_codex_version=%s\\n" "$(command -v ${codex} >/dev/null 2>&1 && ${codex} --version 2>/dev/null | head -n 1 || true)"`,
    'printf "observer_protocol=unavailable\\n"',
    'printf "observer_read_only=true\\n"',
    'printf "observer_model=false\\n"',
    'printf "observer_shell=false\\n"',
    'printf "observer_session=false\\n"',
  ].join("; ");
}

export function buildObserverSshArgs(config) {
  const args = buildSshArgs(config).slice(0, -5);
  args.push(
    "--",
    `${config.user}@${config.host}`,
    "sh",
    "-c",
    shellQuote(buildObserverScript(config)),
  );
  return args;
}

export function buildSshArgs(config) {
  const args = [
    "-F", EMPTY_SSH_CONFIG_SOURCE,
    "-T",
    "-o", "BatchMode=yes",
    "-o", "ConnectTimeout=8",
    "-o", "StrictHostKeyChecking=yes",
    "-o", `UserKnownHostsFile=${config.knownHostsPath}`,
    "-o", `GlobalKnownHostsFile=${EMPTY_SSH_CONFIG_SOURCE}`,
    "-i", config.sshKeyPath,
    "-o", "IdentitiesOnly=yes",
  ];
  if (config.port !== null) args.push("-p", String(config.port));
  args.push(
    "--",
    `${config.user}@${config.host}`,
    "sh",
    "-c",
    shellQuote(buildPreflightScript(config)),
  );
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
    profile: config.profileAlias
      ? { alias: config.profileAlias, path: config.profilePath }
      : null,
    runId: config.runId || null,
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
      "Resolve an optional named profile, then overlay explicit environment values so a reviewed profile cannot hide a local override.",
      "Validate the explicit isolation contract and local test key; host names must resolve directly, without a user SSH alias.",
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
    "  node scripts/smoke-codex-ssh-tier2.mjs --profile zgca_pro6000",
    "  node scripts/smoke-codex-ssh-tier2.mjs --preflight     # bounded read-only SSH check",
    "",
    "Required environment:",
    "  CODEX_SSH_TIER2_HOST             directly resolvable hostname or IP; no SSH alias",
    "  CODEX_SSH_TIER2_USER             dedicated, non-root test account",
    "  CODEX_SSH_TIER2_ROOT             local artifact root, basename ai-agent-workspace-tier2-<id>",
    "  CODEX_SSH_TIER2_REMOTE_ROOT      /.../ai-agent-workspace-tier2-<8-32 hex>",
    "  CODEX_SSH_TIER2_BRANCH           disposable branch prefixed tier2- or tier2/",
    "",
    "Optional environment:",
    "  CODEX_SSH_TIER2_PROFILE         profile alias from scripts/tier2-profiles/<alias>.env",
    "  CODEX_SSH_TIER2_RUN_ID          8-32 lowercase hex; expands {runId} in profile values",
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
    "",
    "Explicit environment values override profile values. Profiles cannot set",
    "PROFILE, RUN_ID or ALLOW_NETWORK, and unknown keys are rejected.",
  ].join("\n");
}
