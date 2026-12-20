import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workflowDir = path.join(repoRoot, ".github", "workflows");
const ciWorkflowPath = path.join(workflowDir, "ci.yml");
const releaseWorkflowPath = path.join(workflowDir, "release.yml");

const m13StackBaseBranches = [
  "docs/m13-architecture",
  "feat/m13-foundation",
  "feat/m13-foundation-2",
  "feat/m13-foundation-3",
  "feat/m13-native-routes",
  "feat/m13-mobile-work-assistant",
];

function globMatches(pattern, value) {
  const expression = pattern
    .split("*")
    .map((segment) => segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${expression}$`).test(value);
}

function readWorkflow(file) {
  const raw = fs.readFileSync(file, "utf8");
  assert.equal(raw.includes("\t"), false, `${path.basename(file)} must not contain tab characters`);
  assert.ok(raw.split(/\r?\n/).length <= 800, `${path.basename(file)} must stay within the 800-line limit`);
  return raw;
}

test("CI triggers main gates and every current M13 stack target without duplicate branch pushes", () => {
  const raw = readWorkflow(ciWorkflowPath);

  assert.match(raw, /^on:\s*$/m);
  assert.match(raw, /^  push:\s*\n    branches:\s*\[main\]\s*$/m);
  assert.match(
    raw,
    /^  pull_request:\s*\n    branches:\s*\n      - main\s*\n      - "docs\/m13-\*"\s*\n      - "feat\/m13-\*"\s*$/m,
  );
  assert.match(raw, /^  workflow_dispatch:\s*$/m);

  const prPatterns = ["main", "docs/m13-*", "feat/m13-*"];
  for (const branch of m13StackBaseBranches) {
    assert.ok(
      prPatterns.some((pattern) => globMatches(pattern, branch)),
      `${branch} must match an explicit pull_request target`,
    );
  }

  assert.equal(/^  push:\s*\n(?:    .+\n){0,2}      - "?(?:docs|feat)\/m13-/m.test(raw), false);
  assert.equal(/^\s*pull_request_target\s*:/m.test(raw), false);
});

test("CI retains the main quality gates and prevents redundant or credential-bearing runs", () => {
  const raw = readWorkflow(ciWorkflowPath);
  const releaseRaw = readWorkflow(releaseWorkflowPath);

  for (const pattern of [
    /^permissions:\s*\n  contents: read\s*$/m,
    /npm ci/,
    /npm run typecheck/,
    /npm run check:lines/,
    /npm run check:i18n/,
    /npm test/,
    /npm run build/,
    /cargo test --manifest-path src-tauri\/Cargo\.toml --lib/,
    /node scripts\/ci-rust-tests\.mjs/,
  ]) {
    assert.match(raw, pattern);
  }

  assert.equal((raw.match(/persist-credentials: false/g) ?? []).length, 2);
  assert.equal(/\bwrite-all\b|:\s*write\b/.test(raw), false);
  assert.equal(/\bsecrets\s*:\s*inherit\b|\$\{\{\s*secrets\./.test(raw), false);

  assert.match(raw, /^concurrency:\s*$/m);
  assert.match(
    raw,
    /group:\s*ci-\$\{\{\s*github\.workflow\s*\}\}-\$\{\{\s*github\.event\.pull_request\.number \|\| github\.ref\s*\}\}/,
  );
  assert.match(raw, /cancel-in-progress:\s*true\s*$/m);

  assert.equal(/^\s*pull_request\s*:/m.test(releaseRaw), false);
  const workflowsWithPullRequest = fs
    .readdirSync(workflowDir)
    .filter((file) => /\.ya?ml$/.test(file))
    .filter((file) => {
      const source = fs.readFileSync(path.join(workflowDir, file), "utf8");
      return /^\s*pull_request\s*:/m.test(source);
    });
  assert.deepEqual(workflowsWithPullRequest, ["ci.yml"]);
});
