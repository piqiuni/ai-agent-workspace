import { randomBytes } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

import {
  configFromEnv,
  TIER2_ENV_KEYS,
  TIER2_PROFILE_ALIAS_RE,
  TIER2_PROFILE_ENV_KEYS,
  loadTier2Profile,
  parseTier2Profile,
  validateTier2Artifacts,
  validateTier2Config,
  validateTier2Env,
} from "./tier2-ssh-config.mjs";
import {
  inspectPackage,
  isStableProductVersion,
} from "./windows-install-acceptance.mjs";

export const NATIVE_ACCEPTANCE_VERSION = 1;
export const NATIVE_ACCEPTANCE_MODES = ["dry-run", "preflight", "run"];
export const ACCEPTANCE_RUN_GATE_ENV = "SOVREL_MULTIMACHINE_ACCEPTANCE_ALLOW_RUN";
export const ACCEPTANCE_PROFILE_ENV = "SOVREL_MULTIMACHINE_ACCEPTANCE_PROFILE";
export const ACCEPTANCE_CHAIN_PROFILE_ENV = "SOVREL_MULTIMACHINE_ACCEPTANCE_CHAIN_PROFILE";
export const ACCEPTANCE_SECRET_FILE_ENV = "SOVREL_MULTIMACHINE_ACCEPTANCE_GATEWAY_SECRET_FILE";

const USER_GATEWAY_PORT = 8060;
const MAX_PROFILE_BYTES = 64 * 1024;
const MAX_ENV_FILE_BYTES = 64 * 1024;
const MAX_SECRET_FILE_BYTES = 16 * 1024;
const SHA256_RE = /^[a-f0-9]{64}$/i;
const RUN_ID_RE = /^[a-f0-9]{8,32}$/;
const PORT_RE = /^\d+$/;
const CHANNEL_RE = /^[A-Za-z0-9._-]{1,64}$/;
const PROFILE_PATH_KEYS = new Set([
  "CODEX_SSH_TIER2_SSH_KEY",
  "CODEX_SSH_TIER2_KNOWN_HOSTS",
]);
const EXTRA_ENV_FILE_KEYS = new Set([
  ACCEPTANCE_CHAIN_PROFILE_ENV,
  ACCEPTANCE_SECRET_FILE_ENV,
]);
const SECRET_LIKE_KEY_RE = /(?:SECRET|PASSWORD|TOKEN|PRIVATE_KEY|API_KEY)/i;

function trimmed(value) {
  return String(value ?? "").trim();
}

function issue(code, field, message) {
  return { code, field, message };
}

function positiveInteger(value, label, min, max) {
  const text = trimmed(value);
  if (!PORT_RE.test(text)) throw new Error(`${label} must be an integer between ${min} and ${max}`);
  const number = Number(text);
  if (!Number.isSafeInteger(number) || number < min || number > max) {
    throw new Error(`${label} must be an integer between ${min} and ${max}`);
  }
  return number;
}

function normalizePort(value) {
  const port = positiveInteger(value, "port", 1024, 65_535);
  if (port === USER_GATEWAY_PORT) {
    throw new Error(`port ${USER_GATEWAY_PORT} belongs to the running user Gateway; choose an isolated port`);
  }
  return port;
}

function pathIsInside(parent, child) {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function safeBasename(value) {
  const text = String(value ?? "");
  if (!text) return null;
  return path.basename(text);
}

/**
 * Remove credential-shaped values and local absolute paths from bounded
 * diagnostics. Reports and logs must remain safe to publish on an Issue.
 */
export function sanitizeDiagnosticText(value, { maxLength = 2_000 } = {}) {
  let text = String(value ?? "")
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi,
      "<private-key>")
    .replace(/(?:ch_session|ch_csrf|authorization|cookie|password|passwd|secret|api[_-]?key|token)\s*[:=]\s*[^\s,;}]+/gi,
      "<redacted>")
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer <redacted>")
    .replace(/\b(?:sk-ant-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,})\b/g,
      "<redacted>")
    .replace(/(?:[A-Za-z]:[\\/][^\s"'<>]+|\/(?:home|Users|tmp|var|srv|opt|workspace|root|etc)\/[^\s"'<>]+)/g,
      "<path>")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length > maxLength) text = `${text.slice(0, maxLength)}... [truncated]`;
  return text;
}

export function parseNativeAcceptanceArgs(argv, env = process.env) {
  const options = {
    mode: "dry-run",
    profile: null,
    chainProfile: null,
    envFile: null,
    packagePath: null,
    expectedSha256: null,
    evidenceDir: null,
    gatewaySecretFile: null,
    runId: null,
    gatewayPort: null,
    timeoutMs: 30_000,
    sshTimeoutMs: 20_000,
    browserChannel: null,
    keep: false,
    json: false,
    help: false,
  };

  const take = (index, arg) => {
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`${arg} requires a value`);
    return value;
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case "--help":
      case "-h":
        options.help = true;
        break;
      case "--dry-run":
        options.mode = "dry-run";
        break;
      case "--preflight":
        options.mode = "preflight";
        break;
      case "--run":
        options.mode = "run";
        break;
      case "--mode": {
        const value = take(index, arg);
        index += 1;
        if (!NATIVE_ACCEPTANCE_MODES.includes(value)) {
          throw new Error(`mode must be one of ${NATIVE_ACCEPTANCE_MODES.join(", ")}`);
        }
        options.mode = value;
        break;
      }
      case "--profile":
      case "--profile-file":
        if (options.profile) throw new Error("--profile may only be given once");
        options.profile = take(index, arg);
        index += 1;
        break;
      case "--chain-profile":
        if (options.chainProfile) throw new Error("--chain-profile may only be given once");
        options.chainProfile = take(index, arg);
        index += 1;
        break;
      case "--env-file":
        if (options.envFile) throw new Error("--env-file may only be given once");
        options.envFile = take(index, arg);
        index += 1;
        break;
      case "--package":
        options.packagePath = take(index, arg);
        index += 1;
        break;
      case "--expected-sha256": {
        const sha = take(index, arg).toLowerCase();
        index += 1;
        if (!SHA256_RE.test(sha)) throw new Error("--expected-sha256 must be 64 hexadecimal characters");
        options.expectedSha256 = sha;
        break;
      }
      case "--evidence-dir":
        options.evidenceDir = take(index, arg);
        index += 1;
        break;
      case "--gateway-secret-file":
        if (options.gatewaySecretFile) throw new Error("--gateway-secret-file may only be given once");
        options.gatewaySecretFile = take(index, arg);
        index += 1;
        break;
      case "--run-id": {
        const runId = take(index, arg).toLowerCase();
        index += 1;
        if (!RUN_ID_RE.test(runId)) {
          throw new Error("--run-id must be 8-32 lowercase hexadecimal characters");
        }
        options.runId = runId;
        break;
      }
      case "--gateway-port":
        options.gatewayPort = normalizePort(take(index, arg));
        index += 1;
        break;
      case "--timeout-ms":
        options.timeoutMs = positiveInteger(take(index, arg), "timeout", 5_000, 120_000);
        index += 1;
        break;
      case "--ssh-timeout-ms":
        options.sshTimeoutMs = positiveInteger(take(index, arg), "ssh timeout", 1_000, 60_000);
        index += 1;
        break;
      case "--browser-channel": {
        const channel = take(index, arg);
        index += 1;
        if (!CHANNEL_RE.test(channel)) throw new Error("--browser-channel contains invalid characters");
        options.browserChannel = channel;
        break;
      }
      case "--keep":
        options.keep = true;
        break;
      case "--json":
        options.json = true;
        break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }

  if (options.help) return options;
  options.profile = options.profile
    ?? (trimmed(env.CODEX_SSH_TIER2_PROFILE) || trimmed(env[ACCEPTANCE_PROFILE_ENV]) || null);
  options.chainProfile = options.chainProfile
    ?? (trimmed(env[ACCEPTANCE_CHAIN_PROFILE_ENV]) || null);
  if (!options.profile) throw new Error("--profile <path-or-alias> is required");
  if (!options.chainProfile) throw new Error("--chain-profile <path-or-alias> is required");
  if (!options.packagePath) throw new Error("--package <path-to-msi> is required");
  if ((options.mode === "preflight" || options.mode === "run") && !options.expectedSha256) {
    throw new Error("--expected-sha256 <64hex> is required for preflight and run");
  }
  if (options.mode === "run" && !options.evidenceDir) {
    throw new Error("--evidence-dir <path> is required for run");
  }
  if (options.runId && !RUN_ID_RE.test(options.runId)) {
    throw new Error("--run-id must be 8-32 lowercase hexadecimal characters");
  }
  return options;
}

async function readStrictFile(filePath, label, maxBytes) {
  const resolved = path.resolve(filePath);
  let info;
  try {
    info = await lstat(resolved);
  } catch (error) {
    throw new Error(`${label} not found: ${safeBasename(resolved) ?? "<path>"}`);
  }
  if (info.isSymbolicLink()) throw new Error(`${label} must be a regular file, not a link`);
  if (!info.isFile()) throw new Error(`${label} is not a regular file`);
  if (info.size > maxBytes) throw new Error(`${label} exceeds ${maxBytes} bytes`);
  return { path: resolved, text: await readFile(resolved, "utf8") };
}

async function loadProfileReference(value, { cwd, profileDir } = {}) {
  const raw = trimmed(value);
  if (!raw) return { alias: null, path: null, values: {}, issues: [issue("profile_missing", "profile", "profile reference is required")] };
  if (TIER2_PROFILE_ALIAS_RE.test(raw) && !raw.includes("/") && !raw.includes("\\")) {
    return loadTier2Profile(raw, profileDir ? { profileDir } : {});
  }
  const filePath = path.resolve(cwd ?? process.cwd(), raw);
  try {
    const file = await readStrictFile(filePath, "profile", MAX_PROFILE_BYTES);
    const parsed = parseTier2Profile(file.text);
    for (const [key, candidate] of Object.entries(parsed.values)) {
      if (PROFILE_PATH_KEYS.has(key) && (candidate.includes("\0") || candidate.includes("BEGIN "))) {
        parsed.issues.push(issue("inline_secret_forbidden", key, "profile values must be paths, not credentials"));
      }
    }
    return {
      alias: safeBasename(file.path)?.replace(/\.env$/i, "") ?? null,
      path: file.path,
      values: parsed.values,
      issues: parsed.issues,
    };
  } catch (error) {
    return {
      alias: safeBasename(filePath)?.replace(/\.env$/i, "") ?? null,
      path: filePath,
      values: {},
      issues: [issue("profile_unreadable", "profile", sanitizeDiagnosticText(error.message))],
    };
  }
}

export async function readAcceptanceEnvFile(envFilePath, { cwd = process.cwd() } = {}) {
  if (!envFilePath) return { path: null, values: {}, issues: [] };
  const values = {};
  const issues = [];
  const seen = new Set();
  try {
    const file = await readStrictFile(
      path.resolve(cwd, envFilePath),
      "env file",
      MAX_ENV_FILE_BYTES,
    );
    for (const [index, raw] of file.text.split(/\r?\n/).entries()) {
      const lineNo = index + 1;
      let line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      if (line.startsWith("export ")) line = line.slice(7).trimStart();
      const separator = line.indexOf("=");
      if (separator <= 0) {
        issues.push(issue("env_syntax", `line ${lineNo}`, "expected KEY=VALUE"));
        continue;
      }
      const key = line.slice(0, separator).trim();
      let value = line.slice(separator + 1).trim();
      if (SECRET_LIKE_KEY_RE.test(key) && !key.endsWith("_FILE") && !PROFILE_PATH_KEYS.has(key)) {
        issues.push(issue("inline_secret_forbidden", key, "secrets must be supplied by file path reference"));
        continue;
      }
      if (!TIER2_ENV_KEYS.includes(key) && !EXTRA_ENV_FILE_KEYS.has(key)) {
        issues.push(issue("env_unknown_key", key, "unknown acceptance environment key"));
        continue;
      }
      if (key === "CODEX_SSH_TIER2_ALLOW_NETWORK") {
        issues.push(issue("network_gate_forbidden", key, "set network gates in the process environment"));
        continue;
      }
      if (seen.has(key)) {
        issues.push(issue("env_duplicate_key", key, "duplicate environment key"));
        continue;
      }
      if (!value) {
        issues.push(issue("env_empty_value", key, "environment values cannot be empty"));
        continue;
      }
      if (value[0] === "'" || value[0] === '"') {
        const quote = value[0];
        if (value.length < 2 || !value.endsWith(quote)) {
          issues.push(issue("env_syntax", key, "quoted value is not terminated"));
          continue;
        }
        value = value.slice(1, -1);
      }
      if (value.includes("\0")) {
        issues.push(issue("env_syntax", key, "NUL is not valid in an environment value"));
        continue;
      }
      values[key] = value;
      seen.add(key);
    }
    return { path: file.path, values, issues };
  } catch (error) {
    return {
      path: path.resolve(cwd, envFilePath),
      values,
      issues: [issue("env_unreadable", "env-file", sanitizeDiagnosticText(error.message))],
    };
  }
}

function mergeEnv(profile, envFile, processEnv) {
  const merged = {};
  for (const [key, value] of Object.entries(profile.values ?? {})) merged[key] = value;
  for (const [key, value] of Object.entries(envFile.values ?? {})) merged[key] = value;
  for (const [key, value] of Object.entries(processEnv ?? {})) {
    if (TIER2_PROFILE_ENV_KEYS.includes(key) && trimmed(value) !== "") merged[key] = String(value);
    if (key === "CODEX_SSH_TIER2_RUN_ID" && trimmed(value) !== "") merged[key] = String(value);
    if (key === "CODEX_SSH_TIER2_ALLOW_NETWORK" && trimmed(value) !== "") merged[key] = String(value);
  }
  return merged;
}

export function buildAcceptancePlan(config, chainConfig, packageInfo, options, secretRef, platform = process.platform) {
  const target = config.user && config.host
    ? `${config.user}@${config.host}${config.port ? `:${config.port}` : ""}`
    : null;
  return {
    mode: options.mode,
    nativeWindows: platform === "win32",
    profile: {
      alias: config.profileAlias,
      file: safeBasename(config.profilePath),
      target,
    },
    chainProfile: {
      alias: chainConfig.profileAlias,
      file: safeBasename(chainConfig.profilePath),
      target: chainConfig.user && chainConfig.host
        ? `${chainConfig.user}@${chainConfig.host}${chainConfig.port ? `:${chainConfig.port}` : ""}`
        : null,
    },
    runId: config.runId || null,
    isolation: {
      rootBasename: safeBasename(config.root),
      remoteRootBasename: safeBasename(config.remoteRoot),
      workspaceBasename: safeBasename(config.workspace),
      codexHomeBasename: safeBasename(config.codexHome),
      branch: config.branch,
      appServer: config.appServer,
      modelMode: config.modelMode,
    },
    package: packageInfo ? {
      file: safeBasename(packageInfo.path),
      bytes: packageInfo.bytes,
      sha256: packageInfo.sha256,
      version: packageInfo.versionFromName,
    } : null,
    secretReference: secretRef ? safeBasename(secretRef) : null,
    topology: {
      directTunnel: "raw-ssh-one-hop",
      chainedTunnel: platform === "win32"
        ? "windows-staged-two-hop-forward"
        : "raw-ssh-proxyjump-two-hop",
      productRouting: "one-hop-only-declared",
    },
  };
}

export async function assessNativeAcceptanceConfiguration(options, {
  env = process.env,
  cwd = process.cwd(),
  platform = process.platform,
  profileDir,
} = {}) {
  const issues = [];
  const warnings = [];
  const envFile = await readAcceptanceEnvFile(options.envFile, { cwd });
  issues.push(...envFile.issues);
  const primary = await loadProfileReference(options.profile, { cwd, profileDir });
  issues.push(...primary.issues);
  const chainReference = options.chainProfile
    || envFile.values[ACCEPTANCE_CHAIN_PROFILE_ENV]
    || "";
  const chain = await loadProfileReference(chainReference, { cwd, profileDir });
  issues.push(...chain.issues);

  const primaryEnv = mergeEnv(primary, envFile, env);
  if (options.runId) primaryEnv.CODEX_SSH_TIER2_RUN_ID = options.runId;
  if (env.CODEX_SSH_TIER2_ALLOW_NETWORK !== undefined) {
    primaryEnv.CODEX_SSH_TIER2_ALLOW_NETWORK = String(env.CODEX_SSH_TIER2_ALLOW_NETWORK);
  }
  const chainEnv = {
    ...chain.values,
    ...(primaryEnv.CODEX_SSH_TIER2_RUN_ID
      ? { CODEX_SSH_TIER2_RUN_ID: primaryEnv.CODEX_SSH_TIER2_RUN_ID }
      : {}),
    ...(env.CODEX_SSH_TIER2_ALLOW_NETWORK !== undefined
      ? { CODEX_SSH_TIER2_ALLOW_NETWORK: String(env.CODEX_SSH_TIER2_ALLOW_NETWORK) }
      : {}),
  };

  const primaryIssues = validateTier2Env(primaryEnv);
  const chainIssues = validateTier2Env(chainEnv);
  issues.push(...primaryIssues, ...chainIssues);
  const config = configFromEnv(primaryEnv, { alias: primary.alias, path: primary.path, values: {} });
  const chainConfig = configFromEnv(chainEnv, { alias: chain.alias, path: chain.path, values: {} });
  if (!primary.issues.length) issues.push(...validateTier2Config(config));
  if (!chain.issues.length) issues.push(...validateTier2Config(chainConfig));

  const primaryArtifacts = issues.length === 0
    ? await validateTier2Artifacts(config)
    : { issues: [], warnings: [], details: null };
  const chainArtifacts = issues.length === 0
    ? await validateTier2Artifacts(chainConfig)
    : { issues: [], warnings: [], details: null };
  issues.push(...primaryArtifacts.issues, ...chainArtifacts.issues);
  warnings.push(...primaryArtifacts.warnings, ...chainArtifacts.warnings);

  let packageInfo = null;
  try {
    packageInfo = await inspectPackage(path.resolve(cwd, options.packagePath));
    if (options.expectedSha256 && packageInfo.sha256 !== options.expectedSha256) {
      issues.push(issue("package_hash_mismatch", "package", "expected SHA-256 does not match the package"));
    }
    if (!isStableProductVersion(packageInfo.versionFromName)) {
      issues.push(issue("package_version_invalid", "package", "package filename must contain a stable x.y.z version"));
    }
  } catch (error) {
    issues.push(issue("package_invalid", "package", sanitizeDiagnosticText(error.message)));
  }

  const secretFile = trimmed(
    options.gatewaySecretFile
    ?? envFile.values[ACCEPTANCE_SECRET_FILE_ENV]
    ?? env[ACCEPTANCE_SECRET_FILE_ENV],
  );
  let secretRef = null;
  if (secretFile) {
    secretRef = path.resolve(cwd, secretFile);
    try {
      const info = await readStrictFile(secretRef, "gateway secret file", MAX_SECRET_FILE_BYTES);
      if (!info.text.trim()) issues.push(issue("secret_reference_empty", "secret-reference", "gateway secret file is empty"));
    } catch (error) {
      issues.push(issue("secret_reference_unreadable", "secret-reference", sanitizeDiagnosticText(error.message)));
    }
  }

  const evidenceDir = options.evidenceDir ? path.resolve(cwd, options.evidenceDir) : null;
  if (options.mode === "run" && !evidenceDir) {
    issues.push(issue("missing_config", "evidence-dir", "--evidence-dir is required for run"));
  }
  if (evidenceDir && evidenceDir === path.resolve(env.USERPROFILE || env.HOME || cwd)) {
    issues.push(issue("evidence_root_unsafe", "evidence-dir", "evidence directory cannot be the user home"));
  }

  const runGateOpen = env[ACCEPTANCE_RUN_GATE_ENV] === "1";
  const networkGateOpen = env.CODEX_SSH_TIER2_ALLOW_NETWORK === "1";
  if (options.mode === "preflight" && !networkGateOpen) {
    issues.push(issue("network_gate_closed", "CODEX_SSH_TIER2_ALLOW_NETWORK", "set CODEX_SSH_TIER2_ALLOW_NETWORK=1 for read-only preflight"));
  }
  if (options.mode === "run" && !runGateOpen) {
    issues.push(issue("run_gate_closed", ACCEPTANCE_RUN_GATE_ENV, `set ${ACCEPTANCE_RUN_GATE_ENV}=1 and pass --run`));
  }
  if (options.mode === "run" && !networkGateOpen) {
    issues.push(issue("network_gate_closed", "CODEX_SSH_TIER2_ALLOW_NETWORK", "set CODEX_SSH_TIER2_ALLOW_NETWORK=1 and pass --run"));
  }
  if (options.mode === "run" && config.appServer === "none") {
    issues.push(issue("runtime_unavailable", "CODEX_SSH_TIER2_APP_SERVER", "run acceptance requires a negotiated Codex app-server runtime"));
  }
  if (platform !== "win32" && (options.mode === "preflight" || options.mode === "run")) {
    issues.push(issue("native_windows_required", "platform", "preflight and run require native Windows (WSL is not a substitute)"));
  }

  const runId = config.runId || primaryEnv.CODEX_SSH_TIER2_RUN_ID || randomBytes(8).toString("hex");
  const plan = buildAcceptancePlan(
    { ...config, profilePath: primary.path, profileAlias: config.profileAlias },
    { ...chainConfig, profilePath: chain.path, profileAlias: chainConfig.profileAlias },
    packageInfo,
    options,
    secretRef,
    platform,
  );
  plan.runId ??= runId;

  return {
    ready: issues.length === 0,
    issues,
    warnings,
    config,
    chainConfig,
    primaryEnv,
    chainEnv,
    packageInfo,
    plan,
    context: {
      profilePath: primary.path,
      chainProfilePath: chain.path,
      envFilePath: envFile.path,
      packagePath: packageInfo?.path ?? path.resolve(cwd, options.packagePath),
      evidenceDir,
      secretFile: secretRef,
      runId,
      gatewaySecret: null,
    },
    gates: {
      nativeWindows: platform === "win32",
      profileValid: primary.issues.length === 0 && validateTier2Config(config).length === 0,
      chainProfileValid: chain.issues.length === 0 && validateTier2Config(chainConfig).length === 0,
      artifactsValid: primaryArtifacts.issues.length === 0 && chainArtifacts.issues.length === 0,
      packageValid: Boolean(packageInfo) && (!options.expectedSha256 || packageInfo.sha256 === options.expectedSha256),
      runGateOpen,
      networkGateOpen,
    },
  };
}

export function formatNativeAcceptanceReport(report) {
  const lines = [
    `Native multimachine acceptance: ${report.mode}${report.diagnosticOnly ? " (diagnostic only)" : ""}`,
    `ok: ${report.ok}`,
    `accepted: ${report.accepted}`,
    `profile: ${report.plan?.profile?.file ?? "none"}`,
    `chain profile: ${report.plan?.chainProfile?.file ?? "none"}`,
    `package: ${report.plan?.package?.file ?? "none"}`,
    `run id: ${report.plan?.runId ?? "none"}`,
    `topology: direct=${report.topology?.directTunnel?.ok ?? "not-run"} chain=${report.topology?.chainedTunnel?.ok ?? "not-run"} productOneHop=${report.topology?.product?.oneHopOnly ?? "unknown"}`,
    `evidence: ${report.evidence?.dirBasename ?? "not-written"}`,
    `issues: ${report.issues?.length ?? 0}`,
  ];
  for (const entry of report.issues ?? []) {
    lines.push(`issue: ${entry.stage ?? "configuration"} [${entry.code}] ${entry.message}`);
  }
  return lines.join("\n");
}

export function installationIsWithin(root, candidate) {
  return pathIsInside(root, candidate);
}
