import { spawnSync } from "node:child_process";
import process from "node:process";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  buildSshArgs,
  configFromEnv,
  describePlan,
  loadTier2Profile,
  parsePreflightReport,
  validatePreflightReport,
  validateTier2Artifacts,
  validateTier2Config,
  validateTier2Env,
} from "./tier2-ssh-config.mjs";

export const TIER2_PREFLIGHT_VERSION = 1;
export const TIER2_PREFLIGHT_MODES = ["dry-run", "preflight"];
const DEFAULT_TIMEOUT_MS = 20_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 60_000;

function trimmed(value) {
  return String(value ?? "").trim();
}

function auditIssue(code, field, message) {
  return { code, field, message };
}

function networkGateOpen(env) {
  return trimmed(env.CODEX_SSH_TIER2_ALLOW_NETWORK) === "1";
}

function normalizeTimeout(value) {
  if (value === undefined || value === null) return DEFAULT_TIMEOUT_MS;
  const timeoutMs = Number(value);
  if (!Number.isInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(`timeout must be an integer between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS} ms`);
  }
  return timeoutMs;
}

/**
 * Resolve a Tier-2 profile, validate the isolation contract, and inspect the
 * local test artifacts without opening a socket. This is the audit step that
 * both dry-run and the explicit network preflight share.
 */
export async function assessTier2Preflight({ env = process.env, profileAlias = "", profileDir } = {}) {
  const envIssues = validateTier2Env(env);
  const alias = trimmed(profileAlias) || trimmed(env.CODEX_SSH_TIER2_PROFILE);
  const profile = alias
    ? await loadTier2Profile(alias, profileDir === undefined ? {} : { profileDir })
    : { alias: null, path: null, values: {}, issues: [] };
  const config = configFromEnv(env, profile);

  const contractIssues = [...envIssues, ...profile.issues];
  if (!profile.issues.length) contractIssues.push(...validateTier2Config(config));

  const artifacts = contractIssues.length
    ? { issues: [], warnings: [], details: null }
    : await validateTier2Artifacts(config);

  const issues = [...contractIssues, ...artifacts.issues];
  return {
    config,
    profile,
    issues,
    warnings: artifacts.warnings,
    details: artifacts.details,
    ready: issues.length === 0,
  };
}

/**
 * Produce an auditable Tier-2 preflight report. Dry-run is the default and
 * never reaches the SSH runner. A network preflight needs an explicit mode,
 * the `CODEX_SSH_TIER2_ALLOW_NETWORK=1` gate, a ready contract and an injected
 * runner; the runner receives exactly one read-only SSH argument vector.
 */
export async function runTier2Preflight(options = {}) {
  const mode = options.mode ?? "dry-run";
  if (!TIER2_PREFLIGHT_MODES.includes(mode)) {
    throw new Error(`preflight mode must be one of ${TIER2_PREFLIGHT_MODES.join(", ")}`);
  }

  const env = options.env ?? process.env;
  const timeoutMs = normalizeTimeout(options.timeoutMs);
  const assessment = await assessTier2Preflight({
    env,
    profileAlias: options.profileAlias,
    profileDir: options.profileDir,
  });
  const plan = describePlan(assessment.config);
  const gateOpen = networkGateOpen(env);
  const target = assessment.config.user && assessment.config.host
    ? `${assessment.config.user}@${assessment.config.host}`
      + (assessment.config.port ? `:${assessment.config.port}` : "")
    : null;

  const report = {
    version: TIER2_PREFLIGHT_VERSION,
    tier: "tier2",
    mode,
    ok: false,
    profile: plan.profile,
    runId: plan.runId,
    target,
    network: {
      mode,
      allowNetwork: gateOpen,
      allowed: false,
      connected: false,
    },
    isolation: plan.isolation,
    artifacts: assessment.details,
    issues: [...assessment.issues],
    warnings: [...assessment.warnings],
    boundary: plan.boundary,
    ssh: {
      attempted: false,
      exitStatus: null,
      signal: null,
      stderr: null,
      error: null,
      report: null,
      errors: [],
    },
    refusal: null,
  };

  if (mode === "dry-run") {
    report.ok = assessment.ready;
    if (!assessment.ready) {
      report.refusal = {
        code: "contract_incomplete",
        message: "dry-run found missing or unsafe Tier-2 configuration",
      };
    }
    return report;
  }

  if (!gateOpen) {
    report.issues.push(auditIssue(
      "network_gate_closed",
      "CODEX_SSH_TIER2_ALLOW_NETWORK",
      "refusing network access; set CODEX_SSH_TIER2_ALLOW_NETWORK=1 explicitly",
    ));
    report.refusal = {
      code: "network_gate_closed",
      message: "preflight requires both --preflight and CODEX_SSH_TIER2_ALLOW_NETWORK=1",
    };
    return report;
  }

  if (!assessment.ready) {
    report.refusal = {
      code: "contract_incomplete",
      message: "refusing network access because the isolation contract or local artifacts are incomplete",
    };
    return report;
  }

  if (typeof options.sshRunner !== "function") {
    report.refusal = {
      code: "ssh_runner_missing",
      message: "no SSH runner was provided; this module never spawns ssh on its own",
    };
    return report;
  }

  report.network.allowed = true;
  report.ssh.attempted = true;

  let result;
  try {
    result = await options.sshRunner(buildSshArgs(assessment.config), { timeoutMs });
  } catch (error) {
    report.ssh.error = error?.message ?? String(error);
    report.refusal = { code: "ssh_runner_error", message: report.ssh.error };
    return report;
  }

  report.ssh.exitStatus = result?.status ?? null;
  report.ssh.signal = result?.signal ?? null;
  report.ssh.stderr = String(result?.stderr ?? "").trim().slice(-4000) || null;
  if (result?.error) {
    report.ssh.error = result.error.message ?? String(result.error);
  }

  if (result?.error || result?.status !== 0) {
    report.refusal = {
      code: "ssh_failed",
      message: `read-only SSH preflight failed (exit ${report.ssh.exitStatus ?? "unknown"})`,
    };
    return report;
  }

  report.network.connected = true;
  const remote = parsePreflightReport(result.stdout ?? "");
  report.ssh.report = remote;
  report.ssh.errors = validatePreflightReport(assessment.config, remote);

  if (report.ssh.errors.length) {
    report.refusal = {
      code: "remote_contract_mismatch",
      message: "the remote Host did not match the isolation contract",
    };
    return report;
  }

  report.ok = true;
  return report;
}

function artifactSummary(artifact, label) {
  if (!artifact) return `${label}=unknown`;
  if (!artifact.exists) return `${label}=missing`;
  return `${label}=${artifact.path}`;
}

export function formatTier2PreflightReport(report) {
  const lines = [
    `Tier-2 SSH preflight: ${report.mode}`,
    `ok: ${report.ok}`,
    `profile: ${report.profile ? `${report.profile.alias} (${report.profile.path})` : "none"}`,
    `run id: ${report.runId ?? "none"}`,
    `target: ${report.target || "none"}`,
    `network: gate=${report.network.allowNetwork ? "set" : "unset"} `
      + `allowed=${report.network.allowed} connected=${report.network.connected}`,
    `isolation: user=${report.isolation.user ?? "none"} `
      + `codex_home=${report.isolation.codexHome || "none"} `
      + `workspace=${report.isolation.workspace || "none"} `
      + `branch=${report.isolation.branch || "none"}`,
    `artifacts: ${artifactSummary(report.artifacts?.root, "root")} `
      + `${artifactSummary(report.artifacts?.sshKey, "ssh_key")} `
      + `${artifactSummary(report.artifacts?.knownHosts, "known_hosts")}`,
    `boundary: read_only=true gateway=false model=false session=false remote_writes=false`,
  ];

  if (report.refusal) lines.push(`refusal: ${report.refusal.code} - ${report.refusal.message}`);
  for (const issue of report.issues) {
    lines.push(`issue: ${issue.field} [${issue.code}] ${issue.message}`);
  }
  for (const warning of report.warnings) lines.push(`warning: ${warning}`);
  if (report.ssh.errors.length) {
    for (const error of report.ssh.errors) lines.push(`remote mismatch: ${error}`);
  }
  if (report.ssh.stderr) lines.push(`ssh stderr: ${report.ssh.stderr}`);
  return lines.join("\n");
}

function usage() {
  return [
    "Usage:",
    "  node scripts/tier2-preflight.mjs                          # dry-run audit",
    "  node scripts/tier2-preflight.mjs --profile zgca_pro6000   # dry-run named profile",
    "  node scripts/tier2-preflight.mjs --preflight              # explicit read-only SSH check",
    "",
    "Options:",
    "  --profile <alias>   profile from scripts/tier2-profiles/<alias>.env",
    "  --preflight         allow one bounded, read-only SSH command",
    "  --dry-run           force dry-run (default)",
    "  --json              print the full audit report as JSON",
    "  --timeout-ms <n>    SSH timeout, default 20000, range 1000..60000",
    "  --help              show this help",
    "",
    "Network access additionally requires CODEX_SSH_TIER2_ALLOW_NETWORK=1.",
    "This preflight never starts a Gateway, model, thread or turn and never",
    "writes to the remote Host.",
  ].join("\n");
}

function parseCli(argv) {
  const options = {
    mode: "dry-run",
    profileAlias: "",
    json: false,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    help: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (!next || next.startsWith("--")) throw new Error(`${arg} requires a value`);
      index += 1;
      return next;
    };

    if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--preflight") options.mode = "preflight";
    else if (arg === "--dry-run") options.mode = "dry-run";
    else if (arg === "--json") options.json = true;
    else if (arg === "--profile") {
      if (options.profileAlias) throw new Error("--profile may only be given once");
      options.profileAlias = value();
    } else if (arg.startsWith("--profile=")) {
      if (options.profileAlias) throw new Error("--profile may only be given once");
      options.profileAlias = arg.slice("--profile=".length);
      if (!options.profileAlias) throw new Error("--profile requires a profile alias");
    } else if (arg === "--timeout-ms") {
      options.timeoutMs = value();
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }

  return options;
}

function sshRunner(args, { timeoutMs }) {
  const result = spawnSync("ssh", args, {
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: 256 * 1024,
  });
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout,
    stderr: result.stderr,
    error: result.error
      ? { message: result.error.message, code: result.error.code }
      : null,
  };
}

async function main(argv) {
  let options;
  try {
    options = parseCli(argv);
  } catch (error) {
    console.error(`${error.message}\n\n${usage()}`);
    process.exitCode = 2;
    return;
  }

  if (options.help) {
    console.log(usage());
    return;
  }

  const report = await runTier2Preflight({
    mode: options.mode,
    profileAlias: options.profileAlias,
    timeoutMs: options.timeoutMs,
    sshRunner,
  });

  console.log(options.json ? JSON.stringify(report, null, 2) : formatTier2PreflightReport(report));
  process.exitCode = report.ok ? 0 : 1;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(`tier2-preflight: ${error.message}`);
    process.exitCode = 1;
  }
}
