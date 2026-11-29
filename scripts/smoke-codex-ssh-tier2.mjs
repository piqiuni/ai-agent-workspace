import { spawnSync } from "node:child_process";
import process from "node:process";

import {
  buildSshArgs,
  configFromEnv,
  describePlan,
  parsePreflightReport,
  usage,
  validatePreflightReport,
  validateTier2Artifacts,
  validateTier2Config,
} from "./tier2-ssh-config.mjs";

const argv = process.argv.slice(2);
const mode = argv.includes("--preflight") ? "preflight" : "dry-run";

if (argv.includes("--help") || argv.includes("-h")) {
  console.log(usage());
  process.exit(0);
}

for (const arg of argv) {
  if (!["--preflight", "--dry-run", "--help", "-h"].includes(arg)) {
    console.error(`Unknown argument: ${arg}\n\n${usage()}`);
    process.exit(2);
  }
}

const config = configFromEnv(process.env);
const issues = validateTier2Config(config);

if (mode === "dry-run") {
  console.log("Tier-2 SSH harness: dry-run (no network access)");
  if (issues.length) {
    console.error("Isolation contract is incomplete:");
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
  console.error("Refusing network access: isolation contract is incomplete.");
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
