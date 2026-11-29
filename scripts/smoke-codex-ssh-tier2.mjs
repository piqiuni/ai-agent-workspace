import { spawnSync } from "node:child_process";
import process from "node:process";

import {
  buildSshArgs,
  configFromEnv,
  describePlan,
  loadTier2Profile,
  parsePreflightReport,
  usage,
  validatePreflightReport,
  validateTier2Artifacts,
  validateTier2Config,
  validateTier2Env,
} from "./tier2-ssh-config.mjs";

const argv = process.argv.slice(2);
const options = { mode: "dry-run", profile: null, help: false };

for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index];
  if (arg === "--help" || arg === "-h") options.help = true;
  else if (arg === "--preflight") options.mode = "preflight";
  else if (arg === "--dry-run") options.mode = "dry-run";
  else if (arg === "--profile") {
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) {
      console.error("--profile requires a profile alias\n\n" + usage());
      process.exit(2);
    }
    if (options.profile) {
      console.error("--profile may only be given once\n\n" + usage());
      process.exit(2);
    }
    options.profile = value;
    index += 1;
  } else if (arg.startsWith("--profile=")) {
    const value = arg.slice("--profile=".length);
    if (!value) {
      console.error("--profile requires a profile alias\n\n" + usage());
      process.exit(2);
    }
    if (options.profile) {
      console.error("--profile may only be given once\n\n" + usage());
      process.exit(2);
    }
    options.profile = value;
  } else {
    console.error(`Unknown argument: ${arg}\n\n${usage()}`);
    process.exit(2);
  }
}

if (options.help) {
  console.log(usage());
  process.exit(0);
}

const envIssues = validateTier2Env(process.env);
const profileAlias = options.profile ?? process.env.CODEX_SSH_TIER2_PROFILE?.trim() ?? "";
let profile = { alias: null, path: null, values: {}, issues: [] };
if (profileAlias) {
  profile = await loadTier2Profile(profileAlias);
}

const config = configFromEnv(process.env, profile);
const issues = [...envIssues, ...profile.issues];
if (!profile.issues.length) issues.push(...validateTier2Config(config));

if (options.mode === "dry-run") {
  console.log("Tier-2 SSH harness: dry-run (no network access)");
  if (profile.path) console.log(`Profile: ${profile.alias} (${profile.path})`);
  if (issues.length) {
    console.error("Isolation contract is incomplete or unsafe:");
    for (const issue of issues) console.error(`- ${issue.field} [${issue.code}]: ${issue.message}`);
    process.exit(1);
  }
  console.log(JSON.stringify(describePlan(config), null, 2));
  console.log("Dry-run only. Add --preflight and CODEX_SSH_TIER2_ALLOW_NETWORK=1 to run the read-only check.");
  process.exit(0);
}

if (process.env.CODEX_SSH_TIER2_ALLOW_NETWORK !== "1") {
  console.error("Refusing network access: set CODEX_SSH_TIER2_ALLOW_NETWORK=1 and pass --preflight explicitly.");
  process.exit(1);
}

if (issues.length) {
  console.error("Refusing network access: isolation contract is incomplete or unsafe.");
  for (const issue of issues) console.error(`- ${issue.field} [${issue.code}]: ${issue.message}`);
  process.exit(1);
}

const artifacts = await validateTier2Artifacts(config);
for (const warning of artifacts.warnings) console.error(`Warning: ${warning}`);
if (artifacts.issues.length) {
  console.error("Refusing network access: local test artifacts are incomplete.");
  for (const issue of artifacts.issues) console.error(`- ${issue.field} [${issue.code}]: ${issue.message}`);
  process.exit(1);
}

const result = spawnSync("ssh", buildSshArgs(config), {
  encoding: "utf8",
  timeout: 20_000,
  windowsHide: true,
  maxBuffer: 256 * 1024,
});

if (result.error || result.status !== 0) {
  console.error(`Tier-2 SSH preflight failed (exit ${result.status ?? "unknown"}).`);
  if (result.error) console.error(result.error.message);
  if (result.stderr) console.error(result.stderr.trim().slice(-4000));
  process.exit(1);
}

const report = parsePreflightReport(result.stdout);
const errors = validatePreflightReport(config, report);
if (errors.length) {
  console.error("Tier-2 SSH preflight did not match the isolation contract:");
  for (const error of errors) console.error(`- ${error}`);
  process.exit(1);
}

console.log(JSON.stringify({
  ok: true,
  tier: "tier2",
  readOnly: true,
  profile: config.profileAlias,
  runId: config.runId || null,
  target: `${config.user}@${config.host}${config.port ? `:${config.port}` : ""}`,
  hostname: report.hostname,
  workspace: report.workspace,
  branch: report.branch,
  codexHome: report.codex_home,
  codexBin: report.codex_bin || null,
  codexVersion: report.codex_version || null,
  appServer: config.appServer,
  modelMode: config.modelMode,
  fullSmoke: "not_implemented",
}, null, 2));
